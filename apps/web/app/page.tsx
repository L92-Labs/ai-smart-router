"use client";

import Link from "next/link";
import { useEffect } from "react";

const DEFAULT_PROJECT_PATH = "/projects/demo/";

export default function Page() {
  useEffect(() => {
    window.location.replace(DEFAULT_PROJECT_PATH);
  }, []);

  return (
    <main className="page">
      <div className="card">
        <h1>AI Smart Router</h1>
        <p className="muted">Opening your control plane…</p>
        <Link className="btn btn-primary" href={DEFAULT_PROJECT_PATH}>
          Open project
        </Link>
      </div>
    </main>
  );
}
