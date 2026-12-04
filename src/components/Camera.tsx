"use client";

import { useEffect, useRef, useState } from "react";
import { CloseIcon } from "@/components/icons";
import { MAX_VIDEO_BYTES, MAX_VIDEO_SECONDS } from "@/lib/limits";

// Photos are sized the same as before uploads: fast on mobile data, under the server limit.
const PHOTO_MAX_SIDE = 2000;
const POSTER_MAX_SIDE = 720;
// ~2.5 Mbps keeps a 3-minute video around 60 MB.
const VIDEO_BITS_PER_SECOND = 2_500_000;
// mp4 with AAC sound first: it plays everywhere, including iPhones viewing the gallery.
const RECORDER_TYPES = [
  "video/mp4;codecs=avc1.42E01E,mp4a.40.2",
  "video/mp4;codecs=avc1,mp4a",
  "video/mp4",
  "video/webm;codecs=vp9,opus",
  "video/webm;codecs=vp8,opus",
  "video/webm",
];

type Mode = "photo" | "video";
type Facing = "environment" | "user";
export type RecordedVideo = { blob: Blob; poster: Blob | null; duration: number; takenAt: number };

function recorderType() {
  if (typeof MediaRecorder === "undefined") return null;
  return RECORDER_TYPES.find((type) => MediaRecorder.isTypeSupported(type)) ?? "";
}

/** Draws the current camera frame, scaled down to `maxSide`, as the camera sees it (never stretched). */
function grabFrame(video: HTMLVideoElement, maxSide: number, quality: number) {
  const scale = Math.min(1, maxSide / Math.max(video.videoWidth, video.videoHeight));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(video.videoWidth * scale);
  canvas.height = Math.round(video.videoHeight * scale);
  canvas.getContext("2d")!.drawImage(video, 0, 0, canvas.width, canvas.height);
  return new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
}

function cameraError(error: unknown) {
  const name = error instanceof DOMException ? error.name : "";
  if (name === "NotAllowedError" || name === "SecurityError")
    return "Camera access is blocked. Allow the camera and microphone for this site in your browser settings, then tap Try again.";
  if (name === "NotFoundError" || name === "OverconstrainedError") return "No camera was found on this device.";
  if (name === "NotReadableError") return "The camera is being used by another app. Close it and tap Try again.";
  return "Couldn't open the camera. Please tap Try again.";
}

const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;

/**
 * Full-screen in-page camera. The browser asks for camera and microphone access the first
 * time; snaps are taken live here, so guests never pick from their gallery.
 *
 * Videos record straight from the camera (the most reliable way on every phone). Switching
 * cameras mid-video saves what was recorded so far and carries on recording with the other
 * camera, so each side is saved as its own clip and nothing is lost.
 */
export function Camera({
  onPhoto,
  onVideo,
  onFailed,
  onClose,
}: {
  onPhoto: (blob: Blob) => void;
  onVideo: (video: RecordedVideo) => void;
  onFailed: (text: string) => void;
  onClose: () => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  // Set when switching cameras mid-video: recording restarts once the other camera is on.
  const resumeRecordingRef = useRef(false);
  const callbacks = useRef({ onVideo, onFailed });
  useEffect(() => {
    callbacks.current = { onVideo, onFailed };
  });

  const [mode, setMode] = useState<Mode>("photo");
  const [facing, setFacing] = useState<Facing>("environment");
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [recordingSince, setRecordingSince] = useState<number | null>(null);
  const [switching, setSwitching] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [flash, setFlash] = useState(0);

  const stopRecording = () => {
    const recorder = recorderRef.current;
    if (recorder?.state === "recording") {
      // Ask for the last piece first; some phones drop it otherwise.
      recorder.requestData();
      recorder.stop();
    }
  };

  const startRecording = () => {
    const stream = streamRef.current;
    const video = videoRef.current;
    if (!stream || !video?.videoWidth) return false;
    const type = recorderType();
    if (type === null) {
      setError("This browser can't record video. Please update it, or take photos instead.");
      return false;
    }
    let recorder: MediaRecorder;
    try {
      recorder = new MediaRecorder(stream, { ...(type && { mimeType: type }), videoBitsPerSecond: VIDEO_BITS_PER_SECOND });
    } catch {
      recorder = new MediaRecorder(stream);
    }
    const chunks: Blob[] = [];
    let bytes = 0;
    const takenAt = Date.now();
    const poster = grabFrame(video, POSTER_MAX_SIDE, 0.8);
    recorder.ondataavailable = (e) => {
      if (!e.data.size) return;
      chunks.push(e.data);
      bytes += e.data.size;
      if (bytes > MAX_VIDEO_BYTES * 0.95) stopRecording();
    };
    recorder.onerror = () => callbacks.current.onFailed("Recording stopped unexpectedly. What was recorded is being saved.");
    recorder.onstop = async () => {
      if (recorderRef.current === recorder) recorderRef.current = null;
      if (!resumeRecordingRef.current) {
        setRecordingSince(null);
        setElapsed(0);
      }
      if (!chunks.length) {
        callbacks.current.onFailed("That video didn't record. Please try again.");
        return;
      }
      // The server wants the plain type, without the codecs part.
      const baseType = (recorder.mimeType || type || "video/mp4").split(";")[0];
      callbacks.current.onVideo({
        blob: new Blob(chunks, { type: baseType }),
        poster: await poster,
        duration: Math.min(MAX_VIDEO_SECONDS, (Date.now() - takenAt) / 1000),
        takenAt,
      });
    };
    try {
      recorder.start(1000);
    } catch {
      callbacks.current.onFailed("Couldn't start recording. Please try again.");
      return false;
    }
    recorderRef.current = recorder;
    setRecordingSince(takenAt);
    setElapsed(0);
    return true;
  };

  useEffect(() => {
    let cancelled = false;
    const open = async () => {
      if (!navigator.mediaDevices?.getUserMedia) {
        setError("This browser can't open the camera. Please open this page in Safari or Chrome.");
        return;
      }
      const video = { facingMode: { ideal: facing }, width: { ideal: 1920 }, height: { ideal: 1080 } };
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video, audio: true });
      } catch (error) {
        // No microphone: still let them take photos and silent videos.
        if (error instanceof DOMException && error.name === "NotFoundError") {
          try {
            stream = await navigator.mediaDevices.getUserMedia({ video, audio: false });
          } catch (retryError) {
            if (!cancelled) setError(cameraError(retryError));
            return;
          }
        } else {
          if (!cancelled) setError(cameraError(error));
          return;
        }
      }
      if (cancelled) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      streamRef.current = stream;
      const el = videoRef.current!;
      el.srcObject = stream;
      await el.play().catch(() => {});
      // Wait for the first frame so the size is known (needed for photos and the video preview).
      if (!el.videoWidth) await new Promise((resolve) => el.addEventListener("loadeddata", resolve, { once: true }));
      if (cancelled) return;
      setReady(true);
      setSwitching(false);
      if (resumeRecordingRef.current) {
        resumeRecordingRef.current = false;
        if (!startRecording()) {
          setRecordingSince(null);
          setElapsed(0);
        }
      }
    };
    void open();
    return () => {
      cancelled = true;
      streamRef.current?.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    };
    // startRecording only reads refs and stable setters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [facing, attempt]);

  useEffect(() => {
    // Leaving the page (phone locked, app switched) stops the camera; save what was recorded first.
    const onHide = () => {
      if (document.visibilityState === "hidden") {
        resumeRecordingRef.current = false;
        stopRecording();
      }
    };
    document.addEventListener("visibilitychange", onHide);
    window.addEventListener("pagehide", onHide);
    return () => {
      document.removeEventListener("visibilitychange", onHide);
      window.removeEventListener("pagehide", onHide);
      resumeRecordingRef.current = false;
      stopRecording();
    };
  }, []);

  useEffect(() => {
    if (recordingSince === null) return;
    const timer = setInterval(() => {
      const seconds = (Date.now() - recordingSince) / 1000;
      setElapsed(seconds);
      if (seconds >= MAX_VIDEO_SECONDS) stopRecording();
    }, 250);
    return () => clearInterval(timer);
  }, [recordingSince]);

  const takePhoto = async () => {
    const video = videoRef.current;
    if (!ready || !video?.videoWidth) return;
    setFlash(Date.now());
    const blob = await grabFrame(video, PHOTO_MAX_SIDE, 0.85);
    if (blob) onPhoto(blob);
    else onFailed("Couldn't take that photo. Please try again.");
  };

  const recording = recordingSince !== null;

  const flip = () => {
    if (switching) return;
    if (recording) {
      // Save this clip, then keep recording once the other camera is on.
      resumeRecordingRef.current = true;
      stopRecording();
    }
    setSwitching(true);
    setReady(false);
    setFacing((f) => (f === "environment" ? "user" : "environment"));
  };

  const shutter = () => {
    if (mode === "photo") void takePhoto();
    else if (recording) {
      resumeRecordingRef.current = false;
      stopRecording();
    } else if (ready) startRecording();
  };

  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-black text-white">
      {/* A fresh element per camera: iPhones can stretch the picture when the same one is reused. */}
      <video
        key={facing}
        ref={videoRef}
        muted
        playsInline
        autoPlay
        className={`absolute inset-0 h-full w-full object-contain ${facing === "user" ? "-scale-x-100" : ""}`}
      />
      {flash > 0 && <div key={flash} className="animate-fade-out pointer-events-none absolute inset-0 bg-white" />}

      <div className="relative flex items-center justify-between px-4 pt-[max(1rem,env(safe-area-inset-top))]">
        <button
          type="button"
          aria-label="Close camera"
          onClick={onClose}
          disabled={recording}
          className="glass flex h-11 w-11 items-center justify-center rounded-full disabled:opacity-0"
        >
          <CloseIcon className="h-5 w-5" />
        </button>
        {recording && (
          <p className="flex items-center gap-2 rounded-full bg-black/50 px-4 py-1.5 font-mono text-sm tabular-nums">
            <span className="h-2.5 w-2.5 animate-pulse rounded-full bg-red-500" />
            {clock(elapsed)} / {clock(MAX_VIDEO_SECONDS)}
          </p>
        )}
        <span className="w-11" />
      </div>

      {error && (
        <div className="relative m-auto max-w-sm px-6 text-center">
          <p className="text-lg">{error}</p>
          <button
            type="button"
            onClick={() => {
              setError(null);
              setAttempt((n) => n + 1);
            }}
            className="mt-6 rounded-2xl bg-accent px-6 py-3 font-semibold text-night"
          >
            Try again
          </button>
        </div>
      )}
      {!error && !ready && <p className="relative m-auto text-muted">{switching ? "Switching camera…" : "Opening camera…"}</p>}

      <div className="relative mt-auto pb-[max(1.5rem,env(safe-area-inset-bottom))]">
        {!recording && (
          <div className="mb-5 flex justify-center gap-6 text-sm font-semibold uppercase tracking-widest">
            {(["photo", "video"] as const).map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => setMode(m)}
                className={`rounded-full px-3 py-1 ${mode === m ? "bg-black/50 text-accent" : "text-white/70"}`}
              >
                {m}
              </button>
            ))}
          </div>
        )}
        <div className="flex items-center justify-between px-10">
          {recording ? (
            <button
              type="button"
              aria-label="Take a photo while recording"
              onClick={() => void takePhoto()}
              disabled={!ready}
              className="flex h-12 w-12 items-center justify-center rounded-full border-2 border-white disabled:opacity-40 active:scale-90"
            >
              <span className="h-9 w-9 rounded-full bg-white" />
            </button>
          ) : (
            <span className="w-12" />
          )}
          <button
            type="button"
            aria-label={mode === "photo" ? "Take photo" : recording ? "Stop recording" : "Start recording"}
            onClick={shutter}
            disabled={!ready && !recording}
            className="flex h-20 w-20 items-center justify-center rounded-full border-4 border-white disabled:opacity-40 active:scale-95"
          >
            <span
              className={`transition-all ${
                mode === "photo"
                  ? "h-16 w-16 rounded-full bg-white"
                  : recording
                    ? "h-8 w-8 rounded-md bg-red-500"
                    : "h-16 w-16 rounded-full bg-red-500"
              }`}
            />
          </button>
          <button
            type="button"
            aria-label="Switch camera"
            onClick={flip}
            disabled={switching}
            className="glass flex h-12 w-12 items-center justify-center rounded-full disabled:opacity-40"
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} className="h-6 w-6" aria-hidden>
              <path d="M4 7h3l2-2h6l2 2h3v12H4z" strokeLinejoin="round" />
              <path d="M9 13a3 3 0 0 1 5.2-2M15 13a3 3 0 0 1-5.2 2M14 9v2h-2M10 17v-2h2" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
        </div>
      </div>
    </div>
  );
}
