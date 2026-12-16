<<<<<<<< HEAD:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-c6cy2wf0-N31IRFt5RTbNl6Pr.js
// omo:_S2NGJWjohFDkMkIW6WicMxnsVcgO-yfuIdIaIKSY10:M2u-5VwQ6y4fIbWBcA-UE_5G7eHaMbvTuLJ5xyvRrFg
|||||||| fdf0c5058d:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-c6cy2wf0-sHXtHGoluAkWGS-J.js
// omo:4eCuJv3xTQL9gFsKLDfZpvu1ftjHw416lYKTZ7fGzBo:M2u-5VwQ6y4fIbWBcA-UE_5G7eHaMbvTuLJ5xyvRrFg
========
// omo:7BC-QNF01YcdRXAJu8gtZRJwYVN9AsMMT6mBzN_95F8:M2u-5VwQ6y4fIbWBcA-UE_5G7eHaMbvTuLJ5xyvRrFg
>>>>>>>> origin/dev:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-c6cy2wf0-BiKKjQJZDHXNNAZp.js
var e=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,t=/^(?:rpc-\d+|[A-Za-z0-9_-]{16,})$/,r=/^rpc-\d+$/,a=/^[A-Za-z0-9_-]{22}$/,i=t=>e.test(t)||r.test(t)||a.test(t),n=/^[0-9a-f]{8}[0-9a-f-]*$/i,f=6,s="here",d=/^([^/]+)\/([^/]+)$/,c=/^[A-Za-z]:/,o=/^[.~]/;function $(e){let t=e.trim();if("self"===t)return{kind:"self"};let r=d.exec(t),a=r?.[1],i=r?.[2];return void 0===a||void 0===i||/\.jsonl$/i.test(t)||t.includes("\\")||c.test(a)||o.test(a)?{kind:"bare",text:t}:{kind:"device",device:a,thread:i,text:t}}var l=(e,t)=>`${e}/${t}`;function u(e){return e.normalize("NFKC").trim().toLowerCase().replace(/\s+/g," ")}export{f as Aa,t as Bi,$ as Hi,n as Ia,i as Vn,u as _t,s as bn,e as ht,l as jt};