// agents/ad-batch/vertical.js
//
// The 9:16 Stories/Reels version of a kept 4:5 ad (Sean, 2026-11-07: "we should be
// building both aspect ratios each time"). Reels and Stories took 38% of 30-day spend
// while every static was 4:5.
//
// The 4:5 is NOT re-rendered at 9:16. Asked to recompose the ad for a tall frame and keep
// text out of the bands Meta draws its UI over, gpt-image-2 and Gemini put the headline
// at 5-13% from the top on every attempt (2026-11-07 live tests), inside the 14% band.
// So the approved 4:5 is placed, centered, on a 9:16 canvas and the model only fills the
// empty bands above and below it (a masked edit). Text and label positions are then
// fixed by construction: a centered 4:5 occupies 14.9%-85.1% of the height, below Meta's
// top band, and a label in the 4:5's lower body lands around 70%. The check still reads
// every render and measures the bands (check.js safeZoneReasons), because the model
// redraws the whole frame and a 4:5 with text near its bottom edge can still reach the
// bottom band.

//
// The 1:1 square (2026-12-02) is made the same way, sideways: the 4:5 is placed, centered,
// full height on a 1360x1360 canvas and only the side bands are filled, then the result is
// resized to 1080x1080. The Ecommerce Alley launch spec asks for square 1080x1080 creatives
// on every Meta ad (Sean: "Add the 1080x1080 image option to the ad generator"). The model
// output is kept whole: pasting the original 4:5 back over it left visible seams on the
// first hand-made squares (2026-12-01).

import sharp from 'sharp';
import { OPENAI_SIZES } from './render.js';

export const VERTICAL_SIZE = OPENAI_SIZES['9:16'].split('x').map(Number); // [w, h]
export const SQUARE_SIZE = OPENAI_SIZES['1:1'].split('x').map(Number);   // [w, h], the canvas
export const SQUARE_OUTPUT = 1080;                                       // what ships
const FEED_SIZE = OPENAI_SIZES['4:5'].split('x').map(Number);
const GREY = { r: 128, g: 128, b: 128 };

export const OUTPAINT_PROMPT = 'This is a finished vertical ad with empty bands at the top and bottom. Fill ONLY those empty bands by extending the existing scene and background seamlessly upward and downward (more wall, sky, surface, table, floor or backdrop, matching its light and style). Keep every part of the existing picture exactly as it is: do not move, redraw, resize or restyle anything, and keep all lettering and the product label exactly where and how they are. Add NO new text, letters, logos, products or characters in the new bands.';

export const GEMINI_OUTPAINT_PROMPT = 'This is a finished vertical ad with two flat grey bands, one at the top and one at the bottom. Replace ONLY those grey bands by extending the existing scene and background seamlessly upward and downward, matching its light and style. Keep everything else exactly as it is: do not move, redraw, resize or restyle anything, and keep all lettering and the product label exactly where and how they are. Add NO new text, letters, logos, products or characters. Output the full image at the same 9:16 size.';

export const SQUARE_OUTPAINT_PROMPT = 'This is a finished square ad with empty bands on the left and right. Fill ONLY those empty bands by extending the existing scene and background seamlessly to the left and right (more wall, surface, table, floor or backdrop, matching its light and style). Keep every part of the existing picture exactly as it is: do not move, redraw, resize or restyle anything, and keep all lettering and the product label exactly where and how they are. Add NO new text, letters, logos, products or characters in the new bands.';

export const GEMINI_SQUARE_OUTPAINT_PROMPT = 'This is a finished square ad with two flat grey bands, one on the left and one on the right. Replace ONLY those grey bands by extending the existing scene and background seamlessly to the left and right, matching its light and style. Keep everything else exactly as it is: do not move, redraw, resize or restyle anything, and keep all lettering and the product label exactly where and how they are. Add NO new text, letters, logos, products or characters. Output the full image at the same 1:1 size.';

/** Prompts per target ratio. */
export const EXTEND = {
  '9:16': { prompt: OUTPAINT_PROMPT, geminiPrompt: GEMINI_OUTPAINT_PROMPT },
  '1:1': { prompt: SQUARE_OUTPAINT_PROMPT, geminiPrompt: GEMINI_SQUARE_OUTPAINT_PROMPT },
};

/** Where the 4:5 sits on the square canvas: full height, horizontally centered. */
export function squarePlacement([w, h] = SQUARE_SIZE, [fw, fh] = FEED_SIZE) {
  const scale = h / fh;
  const pw = Math.round(fw * scale);
  return { width: w, height: h, left: Math.round((w - pw) / 2), innerWidth: pw };
}

/** Where the 4:5 sits on the 9:16 canvas: full width, vertically centered. */
export function placement([w, h] = VERTICAL_SIZE, [fw, fh] = FEED_SIZE) {
  const scale = w / fw;
  const ph = Math.round(fh * scale);
  return { width: w, height: h, top: Math.round((h - ph) / 2), innerHeight: ph };
}

/**
 * Canvas (4:5 centered, transparent bands), mask (transparent = fill, opaque = keep) and a
 * grey-band version for Gemini, which takes no mask.
 */
export async function buildOutpaintInputs(feedPath, ratio = '9:16') {
  if (ratio === '1:1') return buildSquareInputs(feedPath);
  const { width, height, top, innerHeight } = placement();
  const feed = await sharp(feedPath).resize(width, innerHeight, { fit: 'fill' }).png().toBuffer();
  const blank = (bg) => sharp({ create: { width, height, channels: 4, background: bg } });
  const canvas = await blank({ r: 0, g: 0, b: 0, alpha: 0 }).composite([{ input: feed, top, left: 0 }]).png().toBuffer();
  const keep = await sharp({ create: { width, height: innerHeight, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 1 } } }).png().toBuffer();
  const mask = await blank({ r: 0, g: 0, b: 0, alpha: 0 }).composite([{ input: keep, top, left: 0 }]).png().toBuffer();
  const greyCanvas = await blank({ ...GREY, alpha: 1 }).composite([{ input: feed, top, left: 0 }]).png().toBuffer();
  return { canvas, mask, greyCanvas, top, innerHeight, width, height };
}

async function buildSquareInputs(feedPath) {
  const { width, height, left, innerWidth } = squarePlacement();
  const feed = await sharp(feedPath).resize(innerWidth, height, { fit: 'fill' }).png().toBuffer();
  const blank = (bg) => sharp({ create: { width, height, channels: 4, background: bg } });
  const canvas = await blank({ r: 0, g: 0, b: 0, alpha: 0 }).composite([{ input: feed, top: 0, left }]).png().toBuffer();
  const keep = await sharp({ create: { width: innerWidth, height, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 1 } } }).png().toBuffer();
  const mask = await blank({ r: 0, g: 0, b: 0, alpha: 0 }).composite([{ input: keep, top: 0, left }]).png().toBuffer();
  const greyCanvas = await blank({ ...GREY, alpha: 1 }).composite([{ input: feed, top: 0, left }]).png().toBuffer();
  return { canvas, mask, greyCanvas, left, innerWidth, width, height };
}

/** The shipped square: the model's 1:1 output resized to 1080x1080. */
export function toSquareOutput(buffer) {
  return sharp(buffer).resize(SQUARE_OUTPUT, SQUARE_OUTPUT, { fit: 'cover' }).png().toBuffer();
}
