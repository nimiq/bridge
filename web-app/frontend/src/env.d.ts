// For `vp check`, which does not read components. `vue-tsc` does, and prefers the real types.
declare module "*.vue" {
  import type { VaporComponent } from "vue";
  const component: VaporComponent;
  export default component;
}
