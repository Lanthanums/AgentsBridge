import { chromium } from "playwright";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { projectRoot } from "../src/bridge/discover.mjs";

const svg = readFileSync(join(projectRoot, "assets/app-icon.svg"), "utf8");
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({
  viewport: { width: 1024, height: 1024 },
  deviceScaleFactor: 1,
});
await page.setContent(
  `<!doctype html><html><head><style>html,body{margin:0;width:100%;height:100%;background:transparent;overflow:hidden}svg{display:block;width:100vw;height:100vh}</style></head><body>${svg}</body></html>`,
);
const master = await page.screenshot({ omitBackground: true });
writeFileSync(join(projectRoot, "assets/app-icon.png"), master);

async function renderPixels(size) {
  const base64 = await page.evaluate(
    async ({ source, dimension }) => {
      const url = URL.createObjectURL(
        new Blob([source], { type: "image/svg+xml" }),
      );
      const image = new Image();
      await new Promise((resolve, reject) => {
        image.onload = resolve;
        image.onerror = reject;
        image.src = url;
      });
      const canvas = document.createElement("canvas");
      canvas.width = dimension;
      canvas.height = dimension;
      const context = canvas.getContext("2d");
      context.drawImage(image, 0, 0, dimension, dimension);
      URL.revokeObjectURL(url);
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

function createDib(size, rgba) {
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
      data[target++] = rgba[source + 2];
      data[target++] = rgba[source + 1];
      data[target++] = rgba[source];
      data[target++] = rgba[source + 3];
      if (!rgba[source + 3]) {
        const row = 40 + size * size * 4 + (size - 1 - y) * maskStride;
        data[row + (x >> 3)] |= 0x80 >> (x & 7);
      }
    }
  return data;
}

const sizes = [16, 20, 24, 32, 40, 48, 64, 80, 96, 128, 256];
const images = [];
for (const size of sizes)
  images.push({ size, data: createDib(size, await renderPixels(size)) });
await browser.close();

const header = Buffer.alloc(6);
header.writeUInt16LE(0, 0);
header.writeUInt16LE(1, 2);
header.writeUInt16LE(images.length, 4);
const directory = Buffer.alloc(images.length * 16);
let offset = header.length + directory.length;
const payloads = [];
images.forEach(({ size, data }, index) => {
  const entry = index * 16;
  directory.writeUInt8(size === 256 ? 0 : size, entry);
  directory.writeUInt8(size === 256 ? 0 : size, entry + 1);
  directory.writeUInt16LE(1, entry + 4);
  directory.writeUInt16LE(32, entry + 6);
  directory.writeUInt32LE(data.length, entry + 8);
  directory.writeUInt32LE(offset, entry + 12);
  payloads.push(data);
  offset += data.length;
});
writeFileSync(
  join(projectRoot, "assets/app-icon.ico"),
  Buffer.concat([header, directory, ...payloads]),
);
console.log(
  `Generated app-icon.png (1024px) and compatible app-icon.ico (${sizes.join(", ")}px)`,
);
