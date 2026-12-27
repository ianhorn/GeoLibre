// As `lerc-wasm-url.d.ts`: Vite resolves `?url` imports to the served asset's address.
declare module "laz-perf/lib/web/laz-perf.wasm?url" {
  const url: string;
  export default url;
}
