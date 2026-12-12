import React, { useEffect, useState } from 'react';
import {
  DEFAULT_STYLE_CONFIG,
  toMediaUrl,
  type BackgroundType,
  type StyleConfig,
  type SyncedLine,
} from '../shared/types';
import { ensureCustomFontLoaded } from '../utils/fontLoader';
import { MusicInterludeAnimation } from './MusicInterludeAnimation';

interface BackgroundSlot {
  type: BackgroundType;
  src: string;
}

interface SlideRendererProps {
  activeLine: SyncedLine | null;
  styleConfig: StyleConfig;
  isBlank?: boolean;
  isMusicInterlude?: boolean;
  audition?: boolean;
}

function renderBackgroundLayer(slot: BackgroundSlot, onReady?: () => void) {
  if (slot.type === 'gradient') {
    return (
      <div
        className="absolute inset-0 w-full h-full"
        style={{ background: slot.src || DEFAULT_STYLE_CONFIG.backgroundSrc }}
      />
    );
  }
  const url = slot.src.startsWith('http') || slot.src.startsWith('satsang-media://')
    ? slot.src
    : toMediaUrl(slot.src);

  if (slot.type === 'video') {
    return (
      <video
        key={url}
        src={url}
        onLoadedData={onReady}
        autoPlay
        loop
        muted
        playsInline
        className="absolute inset-0 w-full h-full object-cover"
      />
    );
  }

  return (
    <img
      src={url}
      onLoad={onReady}
      alt=""
      draggable={false}
      className="absolute inset-0 w-full h-full object-cover select-none"
    />
  );
}

function BackgroundLayer({ slot, incoming, onShown }: {
  slot: BackgroundSlot;
  incoming: boolean;
  onShown: () => void;
}) {
  const [ready, setReady] = useState(slot.type === 'gradient');
  // Keep the previous picture visible until the replacement has a frame to show.
  return (
    <div
      className="absolute inset-0"
      style={{
        opacity: incoming && !ready ? 0 : 1,
        animation: incoming && ready ? 'backgroundAppear 800ms ease-in-out' : undefined,
      }}
      onAnimationEnd={(event) => {
        if (incoming && event.target === event.currentTarget) onShown();
      }}
    >
      {renderBackgroundLayer(slot, () => setReady(true))}
    </div>
  );
}

/**
 * Shared Focused Slide Renderer used identically by Window 2 (Audience Output)
 * and Window 1's Live Screen Mirror.
 * Features 800ms double-buffered background crossfade and 400ms line slide transition.
 */
export const SlideRenderer: React.FC<SlideRendererProps> = React.memo(({
  activeLine,
  styleConfig,
  isBlank = false,
  isMusicInterlude = false,
  audition = false,
}) => {
  const safeStyle = styleConfig ?? DEFAULT_STYLE_CONFIG;

  const [current, setCurrent] = useState<BackgroundSlot>(() => ({
    type: safeStyle.backgroundType, src: safeStyle.backgroundSrc,
  }));
  const requested = { type: safeStyle.backgroundType, src: safeStyle.backgroundSrc };
  const changing = requested.type !== current.type || requested.src !== current.src;
  const layers = changing ? [current, requested] : [current];

  useEffect(() => {
    ensureCustomFontLoaded(safeStyle.fontFamily, safeStyle.fontAssetPath);
  }, [safeStyle.fontFamily, safeStyle.fontAssetPath]);

  const clampedDim = Math.max(0, Math.min(0.85, safeStyle.backdropDim ?? 0.25));
  const showText = !isBlank && !isMusicInterlude && activeLine !== null && activeLine.text.trim().length > 0;
  const showMusicAnim = !isBlank && !showText && isMusicInterlude;

  return (
    <div className="relative w-full h-full overflow-hidden bg-black select-none [container-type:size]">
      {layers.map((slot, index) => (
        <BackgroundLayer
          key={`${slot.type}::${slot.src}`}
          slot={slot}
          incoming={index === 1}
          onShown={() => setCurrent(slot)}
        />
      ))}
      {isBlank && <div className="absolute inset-0 z-30 bg-black" />}
      {/* Backdrop dimming scrim */}
      <div
        className="absolute inset-0 z-10 transition-colors duration-300"
        style={{ backgroundColor: `rgba(0, 0, 0, ${clampedDim})` }}
      />

      {/* Focused Centered Active Lyric Slide OR Instrumental Music Animation with Smooth Transitions */}
      <div
        className="relative z-20 w-full h-full flex items-center justify-center text-center"
        style={{
          paddingInline: '8cqw',
        }}
      >
        {/* Active lyric slide with smooth 450ms slide-up & fade transition */}
        {showText && activeLine ? (
          <div
            key={`${activeLine.id || activeLine.index}-${activeLine.startTime}`}
            className="animate-slide-line max-w-full break-words whitespace-pre-line leading-[1.28]"
            style={{
              fontFamily: safeStyle.fontFamily,
              fontSize: `min(${safeStyle.fontSizeVw}cqw, ${safeStyle.fontSizeVw * 16 / 9}cqh)`,
              fontWeight: safeStyle.fontWeight,
              color: safeStyle.textColor,
              textShadow: safeStyle.textShadow,
            }}
          >
            {activeLine.text}
          </div>
        ) : showMusicAnim ? (
          /* Instrumental music animation / Harmonic Waves with smooth enter transition */
          <div className="animate-music-enter w-full flex items-center justify-center">
            <MusicInterludeAnimation
              audition={audition}
              variant={safeStyle.musicAnimation ?? 'lotus-pulse'}
              accentColor={safeStyle.textColor === '#FFFFFF' ? '#FCD34D' : safeStyle.textColor}
              scaleFactor={safeStyle.musicAnimationScale ?? 1.0}
            />
          </div>
        ) : null}
      </div>
    </div>
  );
});

