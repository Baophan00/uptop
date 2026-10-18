"use client";

import { useEffect, useState } from "react";

/**
 * Error readout for a machine we cannot open a console on.
 *
 * Everything here is off unless the URL carries ?debug=1, so a normal visitor
 * never sees it. With the flag, the page collects whatever went wrong: uncaught
 * errors, unhandled rejections, and requests that failed (a chunk that 404s is
 * exactly the failure that leaves the wallet missing), and prints them in the
 * bottom corner in plain text.
 *
 * It exists because a screenshot of a console was asked for and never arrived:
 * opening one URL is less to ask than a keyboard shortcut, a tab, and knowing
 * which red lines matter.
 */
type Entry = { kind: string; text: string };

export default function DebugReadout() {
  const [on, setOn] = useState(false);
  const [entries, setEntries] = useState<Entry[]>([]);

  useEffect(() => {
    if (!/[?&]debug=1\b/.test(location.search)) return;
    setOn(true);

    const push = (kind: string, text: string) =>
      setEntries((prev) => [...prev.slice(-14), { kind, text: String(text).slice(0, 220) }]);

    const onError = (e: ErrorEvent) => {
      const t = e.target as HTMLScriptElement | HTMLLinkElement | null;
      if (t && (t as HTMLScriptElement).src) {
        push("tai file loi", `${(t as HTMLScriptElement).src.split("/").pop()} ${t.tagName}`);
      } else {
        // filename + line is what names the file a syntax error sits in: a parse
        // failure never reaches the resource handler above.
        const where = (e as any).filename
          ? `${String((e as any).filename).split("/").pop()}:${(e as any).lineno ?? "?"}`
          : "khong ro file";
        push("loi JS", `${e.message} @ ${where}`);
      }
    };
    const onRejection = (e: PromiseRejectionEvent) => {
      const r: any = e.reason;
      push("loi promise", r?.message ?? r);
    };
    const onResource = (e: Event) => {
      const t = e.target as HTMLScriptElement;
      if (t?.src) push("tai file loi", t.src.split("/").pop() ?? "");
    };

    window.addEventListener("error", onError, true);
    window.addEventListener("unhandledrejection", onRejection);
    document.addEventListener("error", onResource, true);

    push(
      "thong tin",
      `thoi diem ${new Date().toISOString().slice(11, 19)} UTC | man hinh ${innerWidth}x${innerHeight} | ${navigator.userAgent.slice(0, 110)}`
    );

    return () => {
      window.removeEventListener("error", onError, true);
      window.removeEventListener("unhandledrejection", onRejection);
      document.removeEventListener("error", onResource, true);
    };
  }, []);

  if (!on) return null;

  return (
    <div
      style={{
        position: "fixed",
        left: 8,
        bottom: 8,
        zIndex: 9999,
        maxWidth: "min(92vw, 460px)",
        maxHeight: "46vh",
        overflow: "auto",
        background: "#000",
        color: "#0f0",
        border: "1px solid #0f0",
        borderRadius: 4,
        padding: "8px 10px",
        font: "12px/1.45 ui-monospace, monospace",
        whiteSpace: "pre-wrap",
      }}
    >
      <b>LOI TREN MAY NAY ({entries.length})</b>
      {"\n"}
      {entries.length
        ? entries.map((e, i) => `[${e.kind}] ${e.text}`).join("\n")
        : "chua ghi duoc loi nao"}
    </div>
  );
}
