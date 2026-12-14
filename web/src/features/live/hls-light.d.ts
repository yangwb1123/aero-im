declare module 'hls.js/light' {
  // The pinned package publishes types only for its main entry. The player
  // uses the common Hls constructor, events, and media attachment methods.
  export { default } from 'hls.js'
}
