<<<<<<<< HEAD:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-5s0gsk4p-N31IRFt5RTbNl6Pr.js
// omo:8rQPlaiwmQyCv-wGJ19xSluvNYMXaYXJpfIN_P2rjqY:fdS3eguoNAkKL3W-UDUe0noaVvVODMUjbFrhQoZ3yuw
|||||||| fdf0c5058d:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-5s0gsk4p-sHXtHGoluAkWGS-J.js
// omo:Mc2LB3cdTwHp-FmG05kZsg1lDixwrQgkuSF1ZSjitpQ:fdS3eguoNAkKL3W-UDUe0noaVvVODMUjbFrhQoZ3yuw
========
// omo:nToGg8m0eWPG4_BKkF6WPHzeqbDZkKA2G-lw_u1f77E:fdS3eguoNAkKL3W-UDUe0noaVvVODMUjbFrhQoZ3yuw
>>>>>>>> origin/dev:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-5s0gsk4p-BiKKjQJZDHXNNAZp.js
var r=class extends Error{reason;constructor(r,e){super(e),this.name="SyncFormatError",this.reason=r}},e=e=>{if(0===e.length||e.includes("=")||e.length%4==1)throw new r("bad_base64url","expected nonempty unpadded base64url");let n=[],t=0,a=0;for(let o of e){let e="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_".indexOf(o);if(-1===e)throw new r("bad_base64url",`foreign character: ${o}`);t=t<<6|e,a+=6,a>=8&&(a-=8,n.push(t>>a&255))}if(a>0&&t&(1<<a)-1)throw new r("bad_base64url","nonzero trailing bits: not canonical");return new Uint8Array(n)},n=r=>{let e=r.match(/../g);return Uint8Array.from((e??[]).map(r=>Number.parseInt(r,16)))};n("302e020100300506032b657004220420"),n("302a300506032b6570032100");export{e as cs};