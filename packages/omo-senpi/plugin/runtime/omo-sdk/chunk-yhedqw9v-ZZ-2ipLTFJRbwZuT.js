<<<<<<<< HEAD:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-yhedqw9v-ZZ-2ipLTFJRbwZuT.js
// omo:jJWS1Ws9zeUumNKUq1IyitqR0PBwm5KgAkajDunZ5xU:g1yUytaIyex6CMHy3KybbGBRna2UzZLcYqk8xho_Ppk
|||||||| 4b58e28bc3:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-yhedqw9v-ly61Ae4ViFfpUDuK.js
// omo:wLUW0VJ_DCigsrVhPF_RPq5Vrk6PqApjuX6ooIqXw-w:g1yUytaIyex6CMHy3KybbGBRna2UzZLcYqk8xho_Ppk
========
// omo:JXK_OQzlX-IkFwbWuCmb1PhE5uLt9-qn6n1BUKmnTm4:g1yUytaIyex6CMHy3KybbGBRna2UzZLcYqk8xho_Ppk
>>>>>>>> a6b675e7dea79ed79ef359cc0737538621b4ca6a:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-yhedqw9v-LdQUjb5maS9Gdoqm.js
var e=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,t=/^(?:rpc-\d+|[A-Za-z0-9_-]{16,})$/,r=/^rpc-\d+$/,a=/^[A-Za-z0-9_-]{22}$/,i=t=>e.test(t)||r.test(t)||a.test(t),n=/^[0-9a-f]{8}[0-9a-f-]*$/i,f=6,s="here",d=/^([^/]+)\/([^/]+)$/,c=/^[A-Za-z]:/,o=/^[.~]/;function $(e){let t=e.trim();if("self"===t)return{kind:"self"};let r=d.exec(t),a=r?.[1],i=r?.[2];return void 0===a||void 0===i||/\.jsonl$/i.test(t)||t.includes("\\")||c.test(a)||o.test(a)?{kind:"bare",text:t}:{kind:"device",device:a,thread:i,text:t}}var l=(e,t)=>`${e}/${t}`;function u(e){return e.normalize("NFKC").trim().toLowerCase().replace(/\s+/g," ")}export{s as $n,u as At,e as It,l as Jt,$ as as,f as cd,n as dd,i as dr,t as ss};