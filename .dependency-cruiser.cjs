/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: 'the-panel-loads-no-worker-code',
      comment:
        'Orca draws src/panel.tsx in a sandboxed frame that has no Node.js. The panel may load ' +
        '`orca` and files of src that load nothing else. It may import a type from any file. ' +
        '`orca plugin check` and `orca plugin test` run the panel in Node.js, so they cannot see this.',
      severity: 'error',
      from: { path: '^src/panel[.]tsx$' },
      to: { pathNot: '^(src/|orca$)', reachable: true },
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    // An `import type` is gone when Orca loads the file, so it is not a dependency.
    tsPreCompilationDeps: false,
  },
}
