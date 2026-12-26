<<<<<<<< HEAD:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-999wqza4-EAhT9gCCOlmLAGxq.js
// omo:ezv6p09u9ai22iG-Z5sk15dxk3Oo7IjodHnRukady_0:TIWfyBrbtGnVp9KAyRZ_ZlirNZIHTc2FhOAKAxlvl3g
|||||||| e4b56101b8:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-999wqza4-s5Z_VKQOYtDSr52B.js
// omo:8bGXke7aqe8sVcoUtGLRVEBuhvW5qgRPnPcHxF2Z0xI:TIWfyBrbtGnVp9KAyRZ_ZlirNZIHTc2FhOAKAxlvl3g
========
// omo:0Apw1TDouBLHwwy9t9VGzI14EvCTgmkIvCt21eHTsUY:TIWfyBrbtGnVp9KAyRZ_ZlirNZIHTc2FhOAKAxlvl3g
>>>>>>>> ext/17839:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-999wqza4-k1d32Lrlv673so87.js
var e=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,t=/^(?:rpc-\d+|[A-Za-z0-9_-]{16,})$/,r=/^rpc-\d+$/,a=/^[A-Za-z0-9_-]{22}$/,i=t=>e.test(t)||r.test(t)||a.test(t),n=/^[0-9a-f]{8}[0-9a-f-]*$/i,f=6,s="here",d=/^([^/]+)\/([^/]+)$/,c=/^[A-Za-z]:/,o=/^[.~]/;function $(e){let t=e.trim();if("self"===t)return{kind:"self"};let r=d.exec(t),a=r?.[1],i=r?.[2];return void 0===a||void 0===i||/\.jsonl$/i.test(t)||t.includes("\\")||c.test(a)||o.test(a)?{kind:"bare",text:t}:{kind:"device",device:a,thread:i,text:t}}var l=(e,t)=>`${e}/${t}`;function u(e){return e.normalize("NFKC").trim().toLowerCase().replace(/\s+/g," ")}export{u as It,s as Ln,e as Ot,l as Vt,n as ad,f as dd,t as is,i as or,$ as ss};