# Orca runs the TypeScript, and a separate command checks it

The source is TypeScript, and Orca loads the files as they are, so there is still no build step (ADR 0007). Orca removes the types and does not check them. A type error that we added on purpose passed both `orca plugin validate` and `orca plugin check`. The types are therefore checked by `npm run typecheck`, in strict mode, over the source, the tests and their fakes.

Version 0.1.0 was JavaScript with types in JSDoc comments, and nothing ran the type checker. The reason for starting in JavaScript is not recorded.

## Considered Options

- **Keep the JavaScript and only add the check**: it finds the same errors, for a much smaller change. We converted as well, for shorter type declarations.

## Consequences

- **Orca's commands do not replace the type check.** Run both.
- **The check needs Orca installed.** `orca plugin types .` writes Orca's typings to `.orca/types`, which is not in the repository.
- **`tsconfig.json` allows only types that can be erased**, so no enums and no parameter properties.
- **The panel and the worker share one contract**, `src/protocol.ts`. The check catches a payload that one side changes, and a request name that the panel misspells. It does not catch a name that the worker misspells.
- **The script in `guest/index.html` is still JavaScript**, and the check does not read it.
