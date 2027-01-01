# Brave adblock-rust integration

This bundle uses Brave's unmodified `adblock` crate 0.13.3, compiled to WebAssembly.
Upstream: https://github.com/brave/adblock-rust
Engine license: MPL-2.0; full license is in LICENSE-MPL-2.0.txt.
Exact upstream dependency source archives, including their license files, are supplied in sources/.
Cargo.lock records the full dependency graph. src/lib.rs is the Akış İndir ABI wrapper.

Rebuild with Rust 1.99.1 and the wasm32-unknown-unknown standard library:

    cargo build --locked --release --target wasm32-unknown-unknown

Copy target/wasm32-unknown-unknown/release/akis_brave_adblock.wasm here.
Use ../src/filter-store.js to build the list selection recorded in filters.json, including the popup engine;
record both SHA-256 values and list timestamp. The shipped filter cache is built during packaging,
so normal browser startup does not download or compile lists.

Default lists: EasyList, EasyPrivacy, Brave first-party/unbreak rules and AdGuard Turkish.
Exact sources and selected IDs are recorded in filters.json. Fanboy Annoyances is optional.
List authors/license notices are retained in the original text files. EasyList/EasyPrivacy are available
under GPL-3.0-or-later or CC-BY-SA-3.0: https://easylist.to/pages/licence.html

Network rules and standard CSS cosmetic selectors are integrated. This is not a full Brave Shields
implementation: Brave-specific fingerprinting defenses, scriptlet resource bundles and procedural
cosmetic actions are not included. Navigation itself is not blocked. Per-site/global switches let
the user disable filtering when a site's player is affected. No browsing URLs are logged by this module.

Filter updates use the fixed official catalog in ../src/filter-store.js, validate list format and size,
compile in a worker, and commit a verified network/popup pair through one atomic metadata pointer.
Failed updates keep the old generation. The Chromium network stack handles production downloads;
each request is time/size limited. Stale lists are refreshed on startup and checked every six hours.
The added third_party ABI uses Request.is_third_party from the unchanged upstream crate, including
its public-suffix resolver. Standard mode filters third-party network requests; aggressive mode also
checks matching first-party requests. CSS/popup controls and per-origin/global preferences are separate.
Private preferences remain in memory; list management is restricted to normal browsing.
