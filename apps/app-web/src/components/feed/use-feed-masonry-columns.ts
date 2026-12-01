"use client";

import { useEffect, useMemo, useState } from "react";

/** Start with one column for SSR, then distribute cards in row-major order at lg and 2xl. */
export function useFeedMasonryColumns<T>(items: readonly T[]): T[][] {
  const [count, setCount] = useState(1);
  useEffect(() => {
    const mqLg = window.matchMedia("(min-width: 1024px)");
    const mq2xl = window.matchMedia("(min-width: 1536px)");
    const update = () => {
      if (mq2xl.matches) setCount(3);
      else if (mqLg.matches) setCount(2);
      else setCount(1);
    };
    update();
    mqLg.addEventListener("change", update);
    mq2xl.addEventListener("change", update);
    return () => {
      mqLg.removeEventListener("change", update);
      mq2xl.removeEventListener("change", update);
    };
  }, []);

  return useMemo(() => {
    const columns: T[][] = Array.from({ length: count }, () => []);
    items.forEach((item, index) => columns[index % count].push(item));
    return columns;
  }, [items, count]);
}
