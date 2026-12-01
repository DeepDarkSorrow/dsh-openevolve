# Third-party notices

This plugin is a client for [OpenEvolve](https://github.com/codelion/openevolve),
an evolutionary program-search framework created by Asankhaya Sharma and
contributors.

- OpenEvolve is licensed under the Apache License, Version 2.0.
- OpenEvolve is **not** bundled with, vendored into, or modified by this
  plugin. It must be installed separately in the Python interpreter used for
  evolution; the plugin only imports its public entry points at run time.
- If you redistribute OpenEvolve together with this plugin, keep OpenEvolve's
  own `LICENSE` and `NOTICE` files and comply with the Apache-2.0 terms.

Other runtime dependencies (`openai`, `pyyaml`, `numpy`, `tqdm`, `dacite`)
are likewise installed separately by the user and are not bundled here.
