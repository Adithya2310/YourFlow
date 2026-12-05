"use client";
import { useRouter } from "next/navigation";
import { useEffect } from "react";

/** Re-reads server state every few seconds so the demo updates as the agent works. */
export function AutoRefresh({ ms = 4000 }: { ms?: number }) {
  const router = useRouter();
  useEffect(() => {
    const t = setInterval(() => router.refresh(), ms);
    return () => clearInterval(t);
  }, [router, ms]);
  return null;
}
