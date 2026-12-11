<<<<<<<< HEAD:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-7zfra84r-Zn7ElCavh_Z3mOyd.js
// omo:jyabPRKnkvquxg6UIdgiLUm5TG2O66YcLqe_WuUJC9E:OFp0F6OJxRzJpResPyILH3Hx6I-huPGq2UOzf89T3ZE
|||||||| d6f2b549e0:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-7zfra84r-meSz09fC4ZcP7RIA.js
// omo:Dk7704l5OR0e8tj3KN4CZCeCoxCtPntcUt-Jn6v8YLY:OFp0F6OJxRzJpResPyILH3Hx6I-huPGq2UOzf89T3ZE
========
// omo:d7ecI5UtMCEmteRX_GA1oJx48pGwZfkjUrEfeaE2IxY:OFp0F6OJxRzJpResPyILH3Hx6I-huPGq2UOzf89T3ZE
>>>>>>>> origin/dev:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-7zfra84r-R-Y2q_-Q5W6cXpam.js
var r=class extends Error{reason;constructor(r,e){super(e),this.name="SyncFormatError",this.reason=r}},e=e=>{if(0===e.length||e.includes("=")||e.length%4==1)throw new r("bad_base64url","expected nonempty unpadded base64url");let n=[],t=0,a=0;for(let o of e){let e="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_".indexOf(o);if(-1===e)throw new r("bad_base64url",`foreign character: ${o}`);t=t<<6|e,a+=6,a>=8&&(a-=8,n.push(t>>a&255))}if(a>0&&t&(1<<a)-1)throw new r("bad_base64url","nonzero trailing bits: not canonical");return new Uint8Array(n)},n=r=>{let e=r.match(/../g);return Uint8Array.from((e??[]).map(r=>Number.parseInt(r,16)))};n("302e020100300506032b657004220420"),n("302a300506032b6570032100");export{e as Yi};