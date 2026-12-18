/**
 * CommonJS twin of index.js (package.json "main" points here). Empty host half.
 */
module.exports = {
  name: "dsh-plugin-prime-memory-workspace",
  inject: [],
  apply() {
    // no host-side behaviour
  },
};
