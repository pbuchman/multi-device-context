import { useEffect, useState } from "react";

const options = { hour: "numeric", minute: "2-digit" } as const;
const localClock = new Intl.DateTimeFormat(undefined, options);
const clock12 = new Intl.DateTimeFormat(undefined, { ...options, hourCycle: "h12" });
const clock24 = new Intl.DateTimeFormat(undefined, { ...options, hourCycle: "h23" });

export function formatMessageTime(timestamp: number, hour12?: boolean): string {
  const clock = hour12 === undefined ? localClock : hour12 ? clock12 : clock24;
  return clock.format(timestamp);
}

export function useHour12(getHour12: (() => Promise<boolean>) | undefined, active: boolean) {
  const [hour12, setHour12] = useState<boolean>();
  useEffect(() => {
    if (!active || !getHour12) return;
    let current = true;
    void getHour12().then(value => {
      if (current) setHour12(value);
    }, () => { /* Keep the last known clock preference if Android is unavailable. */ });
    return () => { current = false; };
  }, [getHour12, active]);
  return hour12;
}
