import esbuild from "esbuild";
import process from "process";

const production = process.argv[2] === "production";

const ctx = await esbuild.context({
  entryPoints: ["main.ts"],
  bundle: true,
  outfile: "main.js",
  format: "cjs",
  platform: "browser",
  target: "es2021",
  sourcemap: production ? false : "inline",
  minify: production,
  external: [
    "obsidian",
    "electron",
    "node:http",
    "node:process"
  ]
});

if (production) {
  await ctx.rebuild();
  await ctx.dispose();
} else {
  await ctx.watch();
}
