import { captureScreenshot, hasPngDimensions, withChromium } from "./browser-run.mjs";
import { publishAppIcons, readAppIconSource } from "./asset-publication.mjs";
import { parseArgs } from "node:util";
import { isDirectRun } from "../src/bridge/entrypoint.mjs";
import { projectRoot } from "../src/bridge/discover.mjs";

const masterSize = 1024;
const sizes = [16, 20, 24, 32, 40, 48, 64, 80, 96, 128, 256];

/** @param {string} root @param {{check?: boolean}} [options] */
export async function generateAppIcons(root, { check = false } = {}) {
  const source = readAppIconSource(root);
  const { svg } = source;
  const { master, images } = await withChromium({ headless: true }, async (browser) => {
    const page = await browser.newPage({
      viewport: { width: masterSize, height: masterSize },
      deviceScaleFactor: 1,
    });
    await page.setContent(
      `<!doctype html><html><head><style>html,body{margin:0;width:100%;height:100%;background:transparent;overflow:hidden}svg{display:block;width:100vw;height:100vh}</style></head><body>${svg}</body></html>`,
    );
    const master = await captureScreenshot(page, { type: "png", omitBackground: true }, "Invalid icon master");
    // Check the PNG header and dimensions before taking the lower resolutions.
    if (!hasPngDimensions(master, masterSize, masterSize))
      throw new Error("Invalid icon master");
    const images = [];
    for (const size of sizes)
      images.push({ size, data: createDib(size, await renderPixels(page, svg, size)) });
    return { master, images };
  });
  publishAppIcons(source, { png: master, ico: encodeIcon(images) }, { check });
}

/** @param {import("playwright").Page} page @param {string} svg @param {number} size */
async function renderPixels(page, svg, size) {
  const base64 = await page.evaluate(
    async ({ source, dimension }) => {
      const url = URL.createObjectURL(
        new Blob([source], { type: "image/svg+xml" }),
      );
      const image = new Image();
      try {
        await new Promise((resolve, reject) => {
          image.onload = () => resolve(undefined);
          image.onerror = () => reject(new Error("Unable to render the icon SVG"));
          image.src = url;
        });
      } finally {
        URL.revokeObjectURL(url);
      }
      const canvas = document.createElement("canvas");
      canvas.width = dimension;
      canvas.height = dimension;
      const context = canvas.getContext("2d");
      if (!context) throw new Error("Icon rendering requires a 2D canvas");
      context.drawImage(image, 0, 0, dimension, dimension);
      const pixels = context.getImageData(0, 0, dimension, dimension).data;
      let binary = "";
      for (let offset = 0; offset < pixels.length; offset += 32768)
        binary += String.fromCharCode(...pixels.subarray(offset, offset + 32768));
      return btoa(binary);
    },
    { source: svg, dimension: size },
  );
  return Buffer.from(base64, "base64");
}

/** @param {number} size @param {Buffer} rgba */
function createDib(size, rgba) {
  if (rgba.length !== size * size * 4) throw new Error("Invalid icon pixels at " + size + "px");
  const maskStride = Math.ceil(size / 32) * 4;
  const data = Buffer.alloc(40 + size * size * 4 + maskStride * size);
  data.writeUInt32LE(40, 0);
  data.writeInt32LE(size, 4);
  data.writeInt32LE(size * 2, 8);
  data.writeUInt16LE(1, 12);
  data.writeUInt16LE(32, 14);
  data.writeUInt32LE(data.length - 40, 20);
  let target = 40;
  for (let y = size - 1; y >= 0; y--)
    for (let x = 0; x < size; x++) {
      const source = (y * size + x) * 4;
      const alpha = rgba.readUInt8(source + 3);
      data[target++] = rgba.readUInt8(source + 2);
      data[target++] = rgba.readUInt8(source + 1);
      data[target++] = rgba.readUInt8(source);
      data[target++] = alpha;
      if (!alpha) {
        const row = 40 + size * size * 4 + (size - 1 - y) * maskStride;
        const mask = row + (x >> 3);
        data[mask] = data.readUInt8(mask) | (0x80 >> (x & 7));
      }
    }
  return data;
}

/** @param {readonly {size: number, data: Buffer}[]} images */
function encodeIcon(images) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  const directory = Buffer.alloc(images.length * 16);
  let offset = header.length + directory.length;
  const payloads = images.map(({ size, data }, index) => {
    const entry = index * 16;
    directory.writeUInt8(size === 256 ? 0 : size, entry);
    directory.writeUInt8(size === 256 ? 0 : size, entry + 1);
    directory.writeUInt16LE(1, entry + 4);
    directory.writeUInt16LE(32, entry + 6);
    directory.writeUInt32LE(data.length, entry + 8);
    directory.writeUInt32LE(offset, entry + 12);
    offset += data.length;
    return data;
  });
  return Buffer.concat([header, directory, ...payloads]);
}

if (isDirectRun(import.meta)) {
  const { values: { check } } = parseArgs({ options: { check: { type: "boolean" } } });
  await generateAppIcons(projectRoot, { check });
  console.log(
    `${check ? "Verified" : "Generated"} app-icon.png (${masterSize}px) and compatible app-icon.ico (${sizes.join(", ")}px)`,
  );
}
