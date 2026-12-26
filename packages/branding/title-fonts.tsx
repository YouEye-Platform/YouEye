/**
 * The fonts of the older, plain titles (a studio title is drawn as outlines and needs none): where each app serves
 * them, and the tags that have the browser fetch a title's font with the page, before any script runs.
 */

export const FONT_CSS_MAP: Record<string, string> = {
  'Montserrat': '/fonts/montserrat.css',
  'Playfair Display': '/fonts/playfair-display.css',
  'Inter': '/fonts/inter.css',
  'Poppins': '/fonts/poppins.css',
  'Space Grotesk': '/fonts/space-grotesk.css',
  'JetBrains Mono': '/fonts/jetbrains-mono.css',
  'Raleway': '/fonts/raleway.css',
  'Caveat': '/fonts/caveat.css',
  'Outfit': '/fonts/outfit.css',
  'Plus Jakarta Sans': '/fonts/plus-jakarta-sans.css',
  'Lobster': '/fonts/lobster.css',
  'Permanent Marker': '/fonts/permanent-marker.css',
  'Orbitron': '/fonts/orbitron.css',
  'Abril Fatface': '/fonts/abril-fatface.css',
  'Pacifico': '/fonts/pacifico.css',
  'Bungee': '/fonts/bungee.css',
  'Russo One': '/fonts/russo-one.css',
  'Fredoka': '/fonts/fredoka.css',
  'Satisfy': '/fonts/satisfy.css',
  'Righteous': '/fonts/righteous.css',
  'Bangers': '/fonts/bangers.css',
  'Bebas Neue': '/fonts/bebas-neue.css',
  'Dancing Script': '/fonts/dancing-script.css',
  'Comfortaa': '/fonts/comfortaa.css',
  'Oswald': '/fonts/oswald.css',
  'Titan One': '/fonts/titan-one.css',
  'Black Ops One': '/fonts/black-ops-one.css',
  'Creepster': '/fonts/creepster.css',
  'Monoton': '/fonts/monoton.css',
  'Press Start 2P': '/fonts/press-start-2p.css',
  'Audiowide': '/fonts/audiowide.css',
  'Cinzel': '/fonts/cinzel.css',
  'Great Vibes': '/fonts/great-vibes.css',
  'Quicksand': '/fonts/quicksand.css',
  'Archivo Black': '/fonts/archivo-black.css',
};

/** The file with a font's Latin letters, bold where it has a bold: what most titles need first. */
export const FONT_FILE_MAP: Record<string, string> = {
  'Montserrat': '/fonts/montserrat/montserrat-4.ttf',
  'Playfair Display': '/fonts/playfair-display/playfair-display-3.ttf',
  'Inter': '/fonts/inter/inter-4.ttf',
  'Poppins': '/fonts/poppins/poppins-4.ttf',
  'Space Grotesk': '/fonts/space-grotesk/space-grotesk-4.ttf',
  'JetBrains Mono': '/fonts/jetbrains-mono/jetbrains-mono-3.ttf',
  'Raleway': '/fonts/raleway/raleway-4.ttf',
  'Caveat': '/fonts/caveat/caveat-3.ttf',
  'Outfit': '/fonts/outfit/outfit-4.ttf',
  'Plus Jakarta Sans': '/fonts/plus-jakarta-sans/plus-jakarta-sans-4.ttf',
  'Lobster': '/fonts/lobster/lobster-0.ttf',
  'Permanent Marker': '/fonts/permanent-marker/permanent-marker-0.ttf',
  'Orbitron': '/fonts/orbitron/orbitron-3.ttf',
  'Abril Fatface': '/fonts/abril-fatface/abril-fatface-0.ttf',
  'Pacifico': '/fonts/pacifico/pacifico-0.ttf',
  'Bungee': '/fonts/bungee/bungee-0.ttf',
  'Russo One': '/fonts/russo-one/russo-one-0.ttf',
  'Fredoka': '/fonts/fredoka/fredoka-3.ttf',
  'Satisfy': '/fonts/satisfy/satisfy-0.ttf',
  'Righteous': '/fonts/righteous/righteous-0.ttf',
  'Bangers': '/fonts/bangers/bangers-2.woff2',
  'Bebas Neue': '/fonts/bebas-neue/bebas-neue-1.woff2',
  'Dancing Script': '/fonts/dancing-script/dancing-script-2.woff2',
  'Comfortaa': '/fonts/comfortaa/comfortaa-5.woff2',
  'Oswald': '/fonts/oswald/oswald-4.woff2',
  'Titan One': '/fonts/titan-one/titan-one-1.woff2',
  'Black Ops One': '/fonts/black-ops-one/black-ops-one-3.woff2',
  'Creepster': '/fonts/creepster/creepster-0.woff2',
  'Monoton': '/fonts/monoton/monoton-1.woff2',
  'Press Start 2P': '/fonts/press-start-2p/press-start-2p-4.woff2',
  'Audiowide': '/fonts/audiowide/audiowide-1.woff2',
  'Cinzel': '/fonts/cinzel/cinzel-1.woff2',
  'Great Vibes': '/fonts/great-vibes/great-vibes-5.woff2',
  'Quicksand': '/fonts/quicksand/quicksand-2.woff2',
  'Archivo Black': '/fonts/archivo-black/archivo-black-1.woff2',
};

/** Preloads the font of a plain title; nothing for a studio title. */
export function TitleFontPreload({ style }: { style: { fontFamily?: string; mytitle?: unknown } | null | undefined }) {
  return style?.mytitle ? null : <FontPreloadLink fontFamily={style?.fontFamily ?? "Inter"} />;
}

export function FontPreloadLink({ fontFamily }: { fontFamily: string }) {
  const cssPath = FONT_CSS_MAP[fontFamily];
  const fontPath = FONT_FILE_MAP[fontFamily];

  if (!cssPath) return null;

  const fontType = fontPath?.endsWith('.woff2') ? 'font/woff2' : 'font/ttf';

  return (
    <>
      {fontPath && (
        <link
          rel="preload"
          href={fontPath}
          as="font"
          type={fontType}
          crossOrigin="anonymous"
        />
      )}
      <link
        rel="stylesheet"
        href={cssPath}
        data-font-preload={fontFamily}
      />
    </>
  );
}
