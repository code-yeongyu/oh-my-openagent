<<<<<<<< HEAD:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-3kvgstk8-M7TjPs6D3y0ZWm7h.js
// omo:wfHz6wfGVuGB4n8r_YxAkTLOtdCAkEhFH8JQi5BV0l8:z8EtvnIHOIIQmrs1NIRiV1-YGYrymD82FqgvUNtWSY0
|||||||| 6458e8144d:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-3kvgstk8-mp1BQS0TUgJf9tSY.js
// omo:C87GmKYhIYYpQU_NAFeu_6hYJByNpguf83G_jafRXLI:z8EtvnIHOIIQmrs1NIRiV1-YGYrymD82FqgvUNtWSY0
========
// omo:12KBlQR6xcQ0VTxqdGEGSkfpsdYSL5HlTMB643mVSpU:z8EtvnIHOIIQmrs1NIRiV1-YGYrymD82FqgvUNtWSY0
>>>>>>>> origin/dev:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-3kvgstk8-86AeAGV0DKgk43AE.js
var r=class extends Error{reason;constructor(r,e){super(e),this.name="SyncFormatError",this.reason=r}},e=e=>{if(0===e.length||e.includes("=")||e.length%4==1)throw new r("bad_base64url","expected nonempty unpadded base64url");let n=[],t=0,a=0;for(let o of e){let e="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_".indexOf(o);if(-1===e)throw new r("bad_base64url",`foreign character: ${o}`);t=t<<6|e,a+=6,a>=8&&(a-=8,n.push(t>>a&255))}if(a>0&&t&(1<<a)-1)throw new r("bad_base64url","nonzero trailing bits: not canonical");return new Uint8Array(n)},n=r=>{let e=r.match(/../g);return Uint8Array.from((e??[]).map(r=>Number.parseInt(r,16)))};n("302e020100300506032b657004220420"),n("302a300506032b6570032100");export{e as us};