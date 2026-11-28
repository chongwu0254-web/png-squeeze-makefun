# Third-party notice

`zopfli-data.ts` contains the libzopfli WebAssembly binary (base64), as built and
distributed by the `@gfx/zopfli` package (https://github.com/gfx/universal-zopfli-js).

libzopfli is Copyright (c) 2011 Google Inc. and is licensed under the Apache
License, Version 2.0 (http://www.apache.org/licenses/LICENSE-2.0). The
`@gfx/zopfli` package is Copyright (c) 2017 FUJI Goro (gfx), also Apache-2.0.

The loader in `main.ts` is an original minimal implementation of the small
Emscripten runtime surface the module imports (memory, table, fd stubs,
heap growth); no Emscripten glue code is included.
