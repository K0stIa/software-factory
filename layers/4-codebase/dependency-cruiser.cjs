/** Module boundaries of the demo app. */
module.exports = {
  forbidden: [
    {
      name: "no-circular",
      severity: "error",
      from: {},
      to: { circular: true },
    },
    {
      name: "shared-must-not-import-features",
      comment: "shared is the bottom layer; it may not depend on features or the app shell.",
      severity: "error",
      from: { path: "^app/src/shared/" },
      to: { path: "^app/src/(features|app)/" },
    },
    {
      name: "feature-must-not-import-other-feature",
      comment: "A feature talks to another feature only through shared or the app shell.",
      severity: "error",
      from: { path: "^app/src/features/([^/]+)/" },
      to: { path: "^app/src/features/", pathNot: "^app/src/features/$1/" },
    },
    {
      name: "features-must-not-import-app-shell",
      severity: "error",
      from: { path: "^app/src/features/" },
      to: { path: "^app/src/app/" },
    },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: "app/tsconfig.json" },
    enhancedResolveOptions: { extensions: [".ts", ".tsx", ".js", ".jsx"] },
  },
};
