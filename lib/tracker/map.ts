import sharp, { type OverlayOptions } from 'sharp';

/** Decode a Google/Strava encoded polyline into [lat, lng] pairs. */
export function decodePolyline(encoded: string): Array<[number, number]> {
  const points: Array<[number, number]> = [];
  let index = 0;
  let lat = 0;
  let lng = 0;
  while (index < encoded.length) {
    for (const which of [0, 1] as const) {
      let result = 0;
      let shift = 0;
      let byte: number;
      do {
        byte = encoded.charCodeAt(index) - 63;
        if (!Number.isInteger(byte) || byte < 0 || byte > 63 || shift > 30) throw Error('Invalid polyline');
        index += 1;
        result |= (byte & 0x1f) << shift;
        shift += 5;
      } while (byte >= 0x20);
      const delta = result & 1 ? ~(result >> 1) : result >> 1;
      if (which === 0) lat += delta;
      else lng += delta;
    }
    if (Math.abs(lat) > 8500000 || Math.abs(lng) > 18000000) throw Error('Invalid coordinates');
    points.push([lat / 1e5, lng / 1e5]);
  }
  return points;
}

const WIDTH = 384;
const HEIGHT = 240;
const PADDING = 24;
const TILE_SIZE = 256;
const MAX_ZOOM = 17;
const OSM_TILE_URL = 'https://tile.openstreetmap.org';

// Web Mercator: lat/lng -> global pixel coordinates at a given zoom.
function toGlobalPx(lat: number, lng: number, zoom: number): [number, number] {
  const scale = TILE_SIZE * 2 ** zoom;
  const x = ((lng + 180) / 360) * scale;
  const latR = (lat * Math.PI) / 180;
  const y = ((1 - Math.log(Math.tan(latR) + 1 / Math.cos(latR)) / Math.PI) / 2) * scale;
  return [x, y];
}

function pickZoom(points: Array<[number, number]>): number {
  const innerW = WIDTH - PADDING * 2;
  const innerH = HEIGHT - PADDING * 2;
  for (let zoom = MAX_ZOOM; zoom >= 1; zoom -= 1) {
    const px = points.map(([la, ln]) => toGlobalPx(la, ln, zoom));
    const xs = px.map((p) => p[0]);
    const ys = px.map((p) => p[1]);
    const spanX = Math.max(...xs) - Math.min(...xs);
    const spanY = Math.max(...ys) - Math.min(...ys);
    if (spanX <= innerW && spanY <= innerH) return zoom;
  }
  return 1;
}

async function fetchTile(zoom: number, x: number, y: number): Promise<Buffer | null> {
  const max = 2 ** zoom;
  if (y < 0 || y >= max) return null;
  const wrappedX = ((x % max) + max) % max;
  try {
    const res = await fetch(`${OSM_TILE_URL}/${zoom}/${wrappedX}/${y}.png`, {
      headers: { 'User-Agent': 'Stride/1.0 (' + process.env.APP_URL + ')' },
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return null;
    return Buffer.from(await res.arrayBuffer());
  } catch {
    return null;
  }
}

/**
 * Render a route polyline onto real OpenStreetMap tiles as a PNG thumbnail.
 * Falls back to a plain background if tiles cannot be fetched.
 */
export async function renderRoutePng(encodedPolyline: string): Promise<Buffer> {
  const points = decodePolyline(encodedPolyline);
  if (points.length < 2) {
    throw new Error('Polyline has too few points to render');
  }

  const zoom = pickZoom(points);
  const px = points.map(([la, ln]) => toGlobalPx(la, ln, zoom));
  const xs = px.map((p) => p[0]);
  const ys = px.map((p) => p[1]);
  const centerX = (Math.min(...xs) + Math.max(...xs)) / 2;
  const centerY = (Math.min(...ys) + Math.max(...ys)) / 2;
  const left = centerX - WIDTH / 2;
  const top = centerY - HEIGHT / 2;

  if (Math.max(...xs) - Math.min(...xs) > WIDTH || Math.max(...ys) - Math.min(...ys) > HEIGHT)
    throw Error('Route too large');
  // Fetch the tiles covering the viewport and composite them.
  const tileMinX = Math.floor(left / TILE_SIZE);
  const tileMaxX = Math.floor((left + WIDTH) / TILE_SIZE);
  const tileMinY = Math.floor(top / TILE_SIZE);
  const tileMaxY = Math.floor((top + HEIGHT) / TILE_SIZE);

  // Stitch tiles onto a canvas covering the whole tile grid, then crop to
  // the viewport (sharp composites must fit fully inside the canvas).
  const gridW = (tileMaxX - tileMinX + 1) * TILE_SIZE;
  const gridH = (tileMaxY - tileMinY + 1) * TILE_SIZE;
  const cropLeft = Math.round(left - tileMinX * TILE_SIZE);
  const cropTop = Math.round(top - tileMinY * TILE_SIZE);

  const tileJobs: Array<Promise<OverlayOptions | null>> = [];
  for (let tx = tileMinX; tx <= tileMaxX; tx += 1) {
    for (let ty = tileMinY; ty <= tileMaxY; ty += 1) {
      tileJobs.push(
        fetchTile(zoom, tx, ty).then((buf) =>
          buf
            ? {
                input: buf,
                left: (tx - tileMinX) * TILE_SIZE,
                top: (ty - tileMinY) * TILE_SIZE,
              }
            : null,
        ),
      );
    }
  }
  const tiles = (await Promise.all(tileJobs)).filter((t): t is OverlayOptions => t !== null);

  const basemap = await sharp({
    create: {
      width: gridW,
      height: gridH,
      channels: 3,
      background: { r: 245, g: 243, b: 240 },
    },
  })
    .composite(tiles)
    .png()
    .toBuffer();
  const viewport = await sharp(basemap)
    .extract({ left: cropLeft, top: cropTop, width: WIDTH, height: HEIGHT })
    .png()
    .toBuffer();

  const toLocal = ([gx, gy]: [number, number]) => `${(gx - left).toFixed(1)},${(gy - top).toFixed(1)}`;
  const path = px.map(toLocal).join(' ');
  const [startX, startY] = toLocal(px[0]!).split(',');
  const [endX, endY] = toLocal(px[px.length - 1]!).split(',');

  const overlaySvg = `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}">
  <polyline points="${path}" fill="none" stroke="#ffffff" stroke-width="5" stroke-linecap="round" stroke-linejoin="round" opacity="0.9"/>
  <polyline points="${path}" fill="none" stroke="#fc4c02" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>
  <circle cx="${startX}" cy="${startY}" r="5" fill="#2e7d32" stroke="#ffffff" stroke-width="1.5"/>
  <circle cx="${endX}" cy="${endY}" r="5" fill="#c62828" stroke="#ffffff" stroke-width="1.5"/>
  <rect x="${WIDTH - 118}" y="${HEIGHT - 16}" width="118" height="16" fill="#ffffff" opacity="0.75"/>
  <text x="${WIDTH - 4}" y="${HEIGHT - 4}" text-anchor="end" font-family="sans-serif" font-size="10" fill="#333333">© OpenStreetMap</text>
</svg>`;

  return sharp(viewport)
    .composite([{ input: Buffer.from(overlaySvg), left: 0, top: 0 }])
    .png()
    .toBuffer();
}
