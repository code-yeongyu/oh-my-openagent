<<<<<<<< HEAD:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-yx06vwqr-EAhT9gCCOlmLAGxq.js
// omo:IKnLRUaPIGun1kETHY3WqAMCpHOJ2jGbA8cUHkNXyRw:4oGOp6y8cBHF5r1qtoouGuaFfhoGKOEblhb_09VIHQo
|||||||| e4b56101b8:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-yx06vwqr-s5Z_VKQOYtDSr52B.js
// omo:vgkvJx7F-bpp3xQ1Nm4JcN90b0vKV2yULOI7lPK5GEQ:4oGOp6y8cBHF5r1qtoouGuaFfhoGKOEblhb_09VIHQo
========
// omo:Hm3Bvb99LUxh-Zprr60-ZBeNYpPpyfBIkDbeTiCSHKQ:4oGOp6y8cBHF5r1qtoouGuaFfhoGKOEblhb_09VIHQo
>>>>>>>> ext/17839:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-yx06vwqr-k1d32Lrlv673so87.js
var r=class extends Error{reason;constructor(r,e){super(e),this.name="SyncFormatError",this.reason=r}},e=e=>{if(0===e.length||e.includes("=")||e.length%4==1)throw new r("bad_base64url","expected nonempty unpadded base64url");let n=[],t=0,a=0;for(let o of e){let e="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_".indexOf(o);if(-1===e)throw new r("bad_base64url",`foreign character: ${o}`);t=t<<6|e,a+=6,a>=8&&(a-=8,n.push(t>>a&255))}if(a>0&&t&(1<<a)-1)throw new r("bad_base64url","nonzero trailing bits: not canonical");return new Uint8Array(n)},n=r=>{let e=r.match(/../g);return Uint8Array.from((e??[]).map(r=>Number.parseInt(r,16)))};n("302e020100300506032b657004220420"),n("302a300506032b6570032100");export{e as Os};