// The desktop pet window (#/pet): only Cherry, on a transparent strip above the taskbar.
import { useEffect, useState } from "preact/hooks";
import { status } from "../store.ts";
import { Stage } from "./Stage.tsx";

export function PetWindow() {
  const [height, setHeight] = useState(innerHeight);
  useEffect(() => {
    document.documentElement.classList.add("pet-window");
    const onResize = () => setHeight(innerHeight);
    addEventListener("resize", onResize);
    return () => removeEventListener("resize", onResize);
  }, []);
  // Signed out: nothing to show. She appears once the main window is connected.
  if (status.value === "signed_out") return null;
  return <Stage height={height} floorGap={4} reach={420} />;
}
