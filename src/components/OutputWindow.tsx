import React, { useEffect, useState } from 'react';
import { DEFAULT_STYLE_CONFIG, type PresentationPayload } from '../shared/types';
import { SlideRenderer } from './SlideRenderer';

const INITIAL_PAYLOAD: PresentationPayload = {
  isPresenting: true,
  isBlank: false,
  isMusicInterlude: false,
  songId: null,
  songTitle: '',
  activeLine: null,
  styleConfig: DEFAULT_STYLE_CONFIG,
  isPreviewFallback: false,
};

/**
 * Window 2: Audience Output Screen.
 * Renders ONLY the background and centered active lyric slide with cursor hidden
 * on external projectors.
 */
export const OutputWindow: React.FC = () => {
  const [payload, setPayload] = useState<PresentationPayload>(INITIAL_PAYLOAD);

  useEffect(() => {
    let active = true;
    let receivedUpdate = false;
    const unsub = window.satsangAPI.onPresentationUpdate((next) => {
      receivedUpdate = true;
      setPayload(next);
    });
    window.satsangAPI
      .getLatestPresentation()
      .then((initial) => {
        if (active && !receivedUpdate && initial) {
          setPayload(initial);
        }
      })
      .catch(() => {});

    return () => {
      active = false;
      unsub();
    };
  }, []);

  return (
    <div
      className={`w-screen h-screen grid place-items-center overflow-hidden bg-black select-none ${
        payload.isPreviewFallback ? '' : 'cursor-none cursor-hidden'
      }`}
    >
      <div className="aspect-video w-[min(100vw,177.777778vh)]">
        <SlideRenderer
          activeLine={payload.activeLine}
          styleConfig={payload.styleConfig}
          isBlank={payload.isBlank}
          isMusicInterlude={payload.isMusicInterlude}
        />
      </div>
    </div>
  );
};

