/**
 * The home's wallpaper, behind the widgets: a plain colour or gradient, the person's own photo, or a
 * live wallpaper drawn by the frame governor. When the system asks for reduced motion
 * (`prefers-reduced-motion: reduce`) or the person turned animation off, a live wallpaper shows one
 * still frame. A newly picked wallpaper cross-fades over the one before.
 */
"use client";

import { useTheme } from "next-themes";
import { useEffect, useRef, useState } from "react";
import { fade, finished } from "@youeye/motion";
import { BackgroundErrorBoundary } from "./background-error-boundary";
import { LiveWallpaper } from "./live-wallpaper";
import {
  DEFAULT_BACKGROUND,
  normalizeBackground,
  safeImageUrl,
  safeSolidColor,
  type BackgroundConfig,
} from "./background-config";

export { DEFAULT_BACKGROUND, type BackgroundConfig };

interface HomepageBackgroundProps {
  config: BackgroundConfig;
}

/** What makes two wallpapers different pictures (a cross-fade), not the same one with other settings. */
function pictureKey(config: BackgroundConfig): string {
  const s = config.settings;
  switch (config.type) {
    case "solid": return `solid:${s.solidColor ?? ""}`;
    case "image": return `image:${s.imageUrl ?? ""}`;
    case "animated": return `animated:${s.animatedStyle}:${s.animatedPreset}`;
  }
}

function Picture({ config, isDark, shouldDisableAnimations }: {
  config: BackgroundConfig;
  isDark: boolean;
  shouldDisableAnimations: boolean;
}) {
  switch (config.type) {
    case "solid": {
      const color = safeSolidColor(config.settings.solidColor) ?? (isDark ? "#111827" : "#f9fafb");
      // Gradient CSS strings (e.g. "linear-gradient(...)") are saved as solid backgrounds too.
      const isGradient = color.startsWith("linear-gradient") || color.startsWith("radial-gradient");
      return (
        <div
          className="absolute inset-0 w-full h-full"
          style={isGradient ? { background: color } : { backgroundColor: color }}
        />
      );
    }
    case "image": {
      const url = safeImageUrl(config.settings.imageUrl);
      if (!url) return null;
      return (
        <div
          className="absolute inset-0 w-full h-full bg-cover bg-center"
          style={{ backgroundImage: `url("${url}")` }}
        />
      );
    }
    case "animated": {
      const s = config.settings;
      return (
        <BackgroundErrorBoundary>
          <LiveWallpaper
            style={s.animatedStyle ?? "smooth-wavy"}
            preset={s.animatedPreset ?? "sunset"}
            customization={s.customization}
            isDark={isDark}
            still={shouldDisableAnimations}
          />
        </BackgroundErrorBoundary>
      );
    }
  }
}

export function HomepageBackground({ config: raw }: HomepageBackgroundProps) {
  const { resolvedTheme } = useTheme();
  const isDark = resolvedTheme === "dark";
  const [systemPrefersReducedMotion, setSystemPrefersReducedMotion] = useState(false);

  useEffect(() => {
    const motionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
    const updateMotionPreference = () => setSystemPrefersReducedMotion(motionQuery.matches);
    updateMotionPreference();
    motionQuery.addEventListener("change", updateMotionPreference);
    return () => motionQuery.removeEventListener("change", updateMotionPreference);
  }, []);

  const config = normalizeBackground(raw);
  const userDisabledAnimations = config.type === "animated" && config.settings.disableAnimations === true;
  const shouldDisableAnimations = userDisabledAnimations || systemPrefersReducedMotion;

  // The wallpaper on show, and the one it is fading out from.
  const key = pictureKey(config);
  const [layers, setLayers] = useState<{ key: string; config: BackgroundConfig }[]>(() => [{ key, config }]);
  const top = layers[layers.length - 1];
  if (top.key !== key) {
    setLayers([...layers.slice(-1), { key, config }]);
  } else if (top.config !== config && JSON.stringify(top.config) !== JSON.stringify(config)) {
    setLayers([...layers.slice(0, -1), { key, config }]);
  }
  const topRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (layers.length < 2) return;
    const animation = fade(topRef.current, 0, 1);
    let done = false;
    finished(animation, () => {
      if (done) return;
      done = true;
      setLayers((current) => current.slice(-1));
    });
    return () => {
      done = true;
      animation?.cancel();
      setLayers((current) => current.slice(-1));
    };
  }, [layers.length, top.key]);

  return (
    <div className="absolute inset-0 z-0 overflow-hidden">
      {layers.map((layer, i) => (
        <div key={layer.key} ref={i === layers.length - 1 ? topRef : undefined} className="absolute inset-0">
          <Picture config={layer.config} isDark={isDark} shouldDisableAnimations={shouldDisableAnimations} />
        </div>
      ))}
      {/* Subtle gradient overlay for readability on top of background */}
      <div
        className="absolute inset-0 pointer-events-none"
        style={{
          background: isDark
            ? "radial-gradient(ellipse at center, transparent 30%, rgba(0,0,0,0.3) 100%)"
            : "radial-gradient(ellipse at center, transparent 30%, rgba(255,255,255,0.2) 100%)",
        }}
      />
    </div>
  );
}

