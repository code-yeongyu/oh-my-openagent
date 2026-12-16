<<<<<<<< HEAD:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-3kvgstk8-Ti-5FySfANxUL_vS.js
// omo:QdzfFwpYy6RCwiRlcO6o61bWBOL0fh_c2W3Y5Sdj8u4:z8EtvnIHOIIQmrs1NIRiV1-YGYrymD82FqgvUNtWSY0
|||||||| dc2ba84270:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-3kvgstk8-XQ31QFawRaS4UsYo.js
// omo:NBLBhgcXhgx06GIFV8QHN9CyUvCi662kqRZOOs8EWDk:z8EtvnIHOIIQmrs1NIRiV1-YGYrymD82FqgvUNtWSY0
========
// omo:TBNMtcPQ_MuThokNAEdf5hhdIgkXQOcPtqHzN_zRpMg:z8EtvnIHOIIQmrs1NIRiV1-YGYrymD82FqgvUNtWSY0
>>>>>>>> origin/dev:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-3kvgstk8-tJ6Yk-hJ4G3FZCEg.js
var r=class extends Error{reason;constructor(r,e){super(e),this.name="SyncFormatError",this.reason=r}},e=e=>{if(0===e.length||e.includes("=")||e.length%4==1)throw new r("bad_base64url","expected nonempty unpadded base64url");let n=[],t=0,a=0;for(let o of e){let e="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_".indexOf(o);if(-1===e)throw new r("bad_base64url",`foreign character: ${o}`);t=t<<6|e,a+=6,a>=8&&(a-=8,n.push(t>>a&255))}if(a>0&&t&(1<<a)-1)throw new r("bad_base64url","nonzero trailing bits: not canonical");return new Uint8Array(n)},n=r=>{let e=r.match(/../g);return Uint8Array.from((e??[]).map(r=>Number.parseInt(r,16)))};n("302e020100300506032b657004220420"),n("302a300506032b6570032100");export{e as us};