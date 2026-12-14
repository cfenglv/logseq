import { defineConfig } from "vite";
import { createRequire } from "node:module";
import path from "node:path";
import { readFileSync } from "node:fs";
import tailwindcss from "@tailwindcss/postcss";

const load = createRequire(import.meta.url);
const globals = {
  "react": "React",
  "react-dom": "ReactDOM",
  "react-dom/client": "ReactDOMClient",
  "react/jsx-runtime": "ReactJSXRuntime",
};
const installedReact = {
  name: "logseq-installed-react",
  enforce: "pre",
  resolveId(id) {
    if (Object.hasOwn(globals, id)) return "\0logseq:" + id;
  },
  load(id) {
    if (!id.startsWith("\0logseq:")) return;
    const mod = id.slice("\0logseq:".length);
    const names = Object.keys(load(mod)).filter(name => /^[a-zA-Z_$][\w$]*$/.test(name));
    return "const r=globalThis." + globals[mod] + ";export default r;" +
      names.map(name => "export const " + name + "=r." + name + ";").join("");
  },
};
// Mount Buzz's native popup in the theme that owns the channel, even when
// Base UI places a menu, nested picker or dialog outside its inline tree.
const workspacePortals = {
  name: "workspace-buzz-portals",
  enforce: "pre",
  transform(source, id) {
    if (!id.startsWith(path.resolve("src") + path.sep) || !id.endsWith(".tsx") || !source.includes(".Portal")) return;
    const scoped = source.replace(/<(Base(?:Menu|Tooltip|Popover|PreviewCard|Dialog|AlertDialog|Combobox|Select)|Popover)\.Portal(?=[\s>])/g,
      '<$1.Portal className="logseq-buzz" data-color-mode={document.documentElement.dataset.theme ?? "light"}');
    if (scoped !== source) return scoped;
  },
};
const controlStyles = {
  name:"workspace-settings-controls",
  resolveId(id) {
    if (id === "workspace:overlay-styles.css") return path.resolve("workspace-overlay-styles.css");
    if (id === "workspace:settings-controls.css") return path.resolve("workspace-settings-controls.css");
  },
  load(id) {
    if (id === path.resolve("workspace-overlay-styles.css")) {
      const files = ["overlays.css", "forms.css", "search-field.css"].map(file => {
        const source = path.resolve("src/shared/design-system/styles", file);
        this.addWatchFile(source);
        return readFileSync(source, "utf8");
      });
      const css = load("postcss").parse(files.join("\n"), {from:id});
      const utilities = [];
      css.walkAtRules("utility", rule => { utilities.push(rule.toString()); rule.remove(); });
      return '@reference "./src/shared/styles/globals.css";\n'+utilities.join("\n")+'\n@scope (.logseq-buzz) {\n'+css+'\n}';
    }
    if (id !== path.resolve("workspace-settings-controls.css")) return;
    const rules = ["forms.css","settings-group.css"].map(file => {
      const source = path.resolve("src/shared/design-system/styles",file);
      this.addWatchFile(source);
      return readFileSync(source,"utf8");
    });
    return '@reference "./src/shared/styles/globals.css";\n@scope (.ls-agent-settings) {\n'+rules.join("\n")+'\n}';
  },
};

export default defineConfig({
  plugins:[installedReact,workspacePortals,controlStyles],
  base:"./",
  publicDir:false,
  css:{postcss:{plugins:[tailwindcss()]}},
  define:{
    "process.env.NODE_ENV": JSON.stringify("production"),
    __BUZZ_PLUGIN_BUILD__: "false",
  },
  build:{
    target:"chrome140",
    outDir:path.resolve("../../static/js/ls-buzz"),
    emptyOutDir:true,
    assetsInlineLimit:0,
    cssCodeSplit:false,
    rollupOptions:{
      input:{"workspace-cli":path.resolve("workspace-cli-entry.ts"),workspace:path.resolve("workspace-channels.tsx"),
        "workspace-contacts":path.resolve("workspace-contacts.tsx"),
        "workspace-agent":path.resolve("workspace-agent.tsx")},
      output:{
        entryFileNames:"[name].js",
        assetFileNames:asset => asset.names.some(name => name.endsWith(".css"))
          ? "workspace.css" : "assets/[name]-[hash][extname]",
      },
    },
  },
});
