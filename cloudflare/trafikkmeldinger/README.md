# Trafikkmeldingar

Cloudflare Worker på gratisplanen som gjer Fjord1-trafikkmeldingar ferske for Fergeorakelet.

`GET` les den offentlege HTML-sida `https://www.fjord1.no/trafikkmeldingar` (Ibexa REST-viewet `api/ezp/v2/views` svarar 401 og er stengt) og samanliknar med `https://www.fjord1.no/traffic-message-count`, same regel som `scripts/fetch_trafikkmeldinger.py`: les workeren færre meldingar enn teljaren, svarar han 502 (sida har truleg endra layout). Svaret blir hurtiglagra i 90 sekund (`Cache-Control: public, max-age=90, s-maxage=90`). Feil blir ståande i 45 sekund.

Workeren har ingen cron og treng inga GitHub-løyndom. Han startar ikkje `update-trafikkmeldinger.yml`. Den jobben, med GitHub sin `*/5`-cron, er reserve for `data/trafikkmeldinger.json` og blir ofte køyrd berre nokre gonger i døgnet.

## Kvifor worker, og ikkje berre cron

Fila på GitHub blir berre skriven om når meldingane er endra. `fetchedAt` blir ståande, så ho er ikkje eit hjarteslag. Nettlesaren reknar kopien som gammal etter 8 minutt og må då ha ei fersk kjelde. Å starte workflowen oftare ville framleis late Pages bruke tid, og nettlesaren ville gått til `r.jina.ai` mellom commitane. Det ville òg gitt over hundre Actions-køyringar i døgnet. Workeren svarar sjølv, med kort kant-cache.

`r.jina.ai` ligg att i nettlesaren berre om dette endepunktet feilar.

Nodane i JSON-svaret har same form som `normalizeFjord1Node` i `packages/core/messages.js` ventar (`heading`, `content`, `date` som «DD.MM.YYYY, kl. HH:MM», `validFrom.timestamp`, …), pluss `publishedAt` i ISO med Oslo-offset. Sida har ingen id, så klienten lagar `live:`-id frå overskrift og tekst. Klassifiseringa skjer i nettlesaren.

## URL

`workers.dev`-underdomenet høyrer til Cloudflare-kontoen og står ikkje i repoet. Konstanten under er den nettlesaren kallar. Ho må vere lik `MESSAGES_API_URL` i `src/index.js` og `FJORD1_MESSAGES_API` i `assets/app.js` (testen sjekkar det).

```
https://fergeruter-trafikkmeldinger.fergeruter-teitrand.workers.dev/
```

Den adressa er den wrangler gav ved deploy. Endrar ho seg, oppdater `MESSAGES_API_URL` og `FJORD1_MESSAGES_API` saman og auk `?v=`.

## Oppsett

1. Opprett ein Cloudflare-konto om du ikkje har ein. Gratisplanen inkluderer Workers. Signaltur-workeren bruker same konto.
2. Frå denne mappa:

```bash
npx wrangler login
npx wrangler deploy
```

3. Sjekk URL-en wrangler skriv ut:

```bash
curl -sS -D- "https://fergeruter-trafikkmeldinger.fergeruter-teitrand.workers.dev/" | head
```

Svaret skal vere JSON med `messages`, og headerane `access-control-allow-origin: *` og `cache-control: public, max-age=120`. Live URL er `https://fergeruter-trafikkmeldinger.fergeruter-teitrand.workers.dev/`.

## Stopp

Slett workeren eller trekk tilbake ruta. Då går nettlesaren tilbake til `data/trafikkmeldinger.json` og, om den er gammal, til `r.jina.ai`.
