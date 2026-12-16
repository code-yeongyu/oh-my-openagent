<<<<<<<< HEAD:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-3kvgstk8-BpQM1J1VzPSdhCUM.js
// omo:VosGttuvsMJ-Ok7e-pi4na4sAGKf07lyq0eNGH8rUpo:z8EtvnIHOIIQmrs1NIRiV1-YGYrymD82FqgvUNtWSY0
|||||||| b9ef4a07ff9:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-3kvgstk8-86AeAGV0DKgk43AE.js
// omo:12KBlQR6xcQ0VTxqdGEGSkfpsdYSL5HlTMB643mVSpU:z8EtvnIHOIIQmrs1NIRiV1-YGYrymD82FqgvUNtWSY0
========
// omo:wcAVW39M5MUq3qa56cqUB1hnbAvaRujMXv1I0AhnvTk:z8EtvnIHOIIQmrs1NIRiV1-YGYrymD82FqgvUNtWSY0
>>>>>>>> origin/dev:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-3kvgstk8-WyPYGvSciYwSesiI.js
var r=class extends Error{reason;constructor(r,e){super(e),this.name="SyncFormatError",this.reason=r}},e=e=>{if(0===e.length||e.includes("=")||e.length%4==1)throw new r("bad_base64url","expected nonempty unpadded base64url");let n=[],t=0,a=0;for(let o of e){let e="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_".indexOf(o);if(-1===e)throw new r("bad_base64url",`foreign character: ${o}`);t=t<<6|e,a+=6,a>=8&&(a-=8,n.push(t>>a&255))}if(a>0&&t&(1<<a)-1)throw new r("bad_base64url","nonzero trailing bits: not canonical");return new Uint8Array(n)},n=r=>{let e=r.match(/../g);return Uint8Array.from((e??[]).map(r=>Number.parseInt(r,16)))};n("302e020100300506032b657004220420"),n("302a300506032b6570032100");export{e as us};