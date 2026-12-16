<<<<<<<< HEAD:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-ase63am9-9Mp99fB9sj8lt_FS.js
// omo:GUlSa3Zad4QawfPuHS3AjZbI4ydFB4-l_g7kyYKIxD4:N-GxaEZ3sK5sR3O5fJDGFmWlzi56Sz9sAqNB9QwSB-4
|||||||| 419fc58aa1:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-ase63am9-_ChMUDucs-OS3IEz.js
// omo:p8qZp9eJNqNglWFM1lHX0TBiUcw8vPYAWJxrsAl3L3k:N-GxaEZ3sK5sR3O5fJDGFmWlzi56Sz9sAqNB9QwSB-4
========
// omo:Hc1UVG-Ki2xp_RExxJ6jfvYS3TCe5qjcn5ztvK8Slks:N-GxaEZ3sK5sR3O5fJDGFmWlzi56Sz9sAqNB9QwSB-4
>>>>>>>> origin/dev:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-ase63am9-XQ31QFawRaS4UsYo.js
var e=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,t=/^(?:rpc-\d+|[A-Za-z0-9_-]{16,})$/,r=/^rpc-\d+$/,a=/^[A-Za-z0-9_-]{22}$/,i=t=>e.test(t)||r.test(t)||a.test(t),n=/^[0-9a-f]{8}[0-9a-f-]*$/i,f=6,s="here",d=/^([^/]+)\/([^/]+)$/,c=/^[A-Za-z]:/,o=/^[.~]/;function $(e){let t=e.trim();if("self"===t)return{kind:"self"};let r=d.exec(t),a=r?.[1],i=r?.[2];return void 0===a||void 0===i||/\.jsonl$/i.test(t)||t.includes("\\")||c.test(a)||o.test(a)?{kind:"bare",text:t}:{kind:"device",device:a,thread:i,text:t}}var l=(e,t)=>`${e}/${t}`;function u(e){return e.normalize("NFKC").trim().toLowerCase().replace(/\s+/g," ")}export{f as $a,t as Gi,$ as Ki,n as Na,i as Vn,u as _t,s as bn,e as ht,l as jt};