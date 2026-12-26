import fs from "node:fs";
import path from "node:path";
import * as esbuild from "esbuild";

const outDir = process.env.COMMAND_WEB_DIST || path.resolve("dist");
fs.mkdirSync(outDir, { recursive: true });

const uiBundle = await esbuild.build({
  entryPoints: ["src/ui.mjs"],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: ["es2022"],
  minify: true,
  write: false,
});

const jsCode = uiBundle.outputFiles[0].text;
const template = fs.readFileSync("src/template.html", "utf-8");
const safeJs = jsCode.replace(/<\/script>/gi, "<\\/script>");
const marker = "<!-- INLINE_BUNDLE -->";
const markerIdx = template.indexOf(marker);
if (markerIdx === -1) throw new Error("Marker <!-- INLINE_BUNDLE --> not found in template.html");
const finalHtml = template.slice(0, markerIdx) + `<script>${safeJs}</script>` + template.slice(markerIdx + marker.length);

const appHtmlOut = path.join(outDir, "app.html");
fs.writeFileSync(appHtmlOut, finalHtml, "utf-8");

const serverOut = path.join(outDir, "server.cjs");
await esbuild.build({
  entryPoints: ["src/server.mjs"],
  bundle: true,
  format: "cjs",
  platform: "node",
  target: ["node22"],
  outfile: serverOut,
});

console.log(`Built UI HTML: ${appHtmlOut} (${(fs.statSync(appHtmlOut).size / 1024).toFixed(1)} KB)`);
console.log(`Built MCP Server: ${serverOut} (${(fs.statSync(serverOut).size / 1024).toFixed(1)} KB)`);
