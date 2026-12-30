# Estrazione Erigon

## Scelta della trace

| Modalità | Receipt | Trace completa con memoria | callTracer |
| --- | --- | --- | --- |
| Events | Sì | No | No |
| Events-storage-internalPartial | Sì | Sì | No |
| Events-storage-internalExtended | Sì | Se serve lo storage pubblico e il layout è disponibile, oppure con DEBUG_TRACE attivo | Sì |
| All | Sì | Sempre | Sì |

Il flag storico `storageInternalTransactio` abilita lo storage interno in modalità All. In questo caso il worker conserva gli opcode con i dati di memoria anche se il contratto pubblico è privo di layout. Associa le operazioni di lettura e scrittura ai singoli frame prima di applicare il layout di ciascun contratto interno. La disponibilità della trace da sola non garantisce la decodifica di un contratto privo di layout.

La stessa receipt fornisce `gasUsed`, stato e log. Se si filtra per gas consumato, il coordinatore richiede le receipt in batch prima di applicare il filtro e le passa ai worker. Il limite di gas della transazione resta distinto dal consumo effettivo.

In Partial ogni chiamata riceve un percorso progressivo nel proprio livello, ad esempio `0_1`, `0_1_1` e `0_2`. Il parser associa gli opcode da `LOG0` a `LOG4` alla chiamata attiva, scarta i log dei sottoalberi annullati e verifica l'ordine degli emittenti e dei topic rispetto alla receipt. In Extended e All il worker richiede `callTracer` con `withLog` e confronta i log con la receipt per indice e contenuto. Se la corrispondenza fallisce, l'estrazione con chiamate interne conserva gli eventi a livello di transazione e segnala un esito parziale.

Le cache delle ABI, dei decoder, delle implementazioni e dei log vengono ricreate per ogni transazione. Una DELEGATECALL con input corrispondente può identificare l'implementazione storica. I precompile riconosciuti hanno `contractType = "precompile"`, conservano l'input e usano un nome leggibile come `identity` o `ecrecover`. Gli indirizzi senza una regola di attivazione nota seguono il percorso ABI ordinario.

## Configurazione

| Variabile di ambiente | Valore iniziale | Uso |
| --- | --- | --- |
| EXTRACTION_WORKERS | 2 | Processi persistenti per estrazione, da 1 a 8 |
| WORKER_MAX_RSS_MB | 1536 | Soglia RSS in MiB per ricreare il processo dopo il lavoro corrente |
| RPC_BATCH_SIZE | 20 | Richieste per batch di transazioni o blocchi, da 1 a 100 |
| EXPLORER_RPS | 2 | Frequenza per chiave API nel processo coordinatore, da 1 a 100 |
| UNVERIFIED_TTL_SECONDS | 86400 | Durata della cache dei contratti esplicitamente non verificati |
| EXTRACTION_RESUME | true | Impostare a false per ignorare i checkpoint |
| DUPLICATE_EVENTS | true | Con false ogni evento interno compare solo nella chiamata che lo ha emesso |
| DEBUG_TRACE | false | Riestrazione con artefatti di debug, senza ripresa da checkpoint |

Le richieste dei worker al provider passano per il coordinatore. I processi server e baseline eseguiti in container separati hanno limiti indipendenti. Le firme candidate di 4byte restano in cache per un'ora. I timeout e i limiti temporanei del provider sono distinti dai contratti non verificati. Il pool si chiude al termine dell'estrazione.

## Dati e ripresa

La ricerca usa pagine da 1.000 trace in intervalli disgiunti da 10.000 blocchi. Il backend elabora ogni pagina prima di richiedere la successiva. Le risposte batch vengono ordinate per ID RPC. La cache dei blocchi conserva solo il timestamp.

Il primo avvio di un'estrazione crea, se assente, l'indice non univoco su `ContractData.contractAddress`. I documenti delle transazioni includono `extractionCoverage` per distinguere le modalità, la revisione e le estrazioni parziali. La ricerca usa la stessa collection della scrittura. Quando viene richiesta una copertura maggiore il worker può aggiornare il documento esistente, conservandone l'identificativo. Un risultato parziale o una revisione ormai superata non sostituiscono il documento precedente.

La versione 2 di `extractionCoverage` identifica le estrazioni con gas, eventi e identificativi corretti. Per aggiornare i dati storici, rieseguire l'estrazione sullo stesso intervallo con la stessa modalità o una più completa. I vecchi documenti e i checkpoint precedenti vengono esclusi dalla cache. Gli aggiornamenti riusciti mantengono gli `_id`. Le estrazioni che restituiscono i dati in memoria, quelle con sorgenti caricati e quelle in debug ripartono sempre dall'intervallo richiesto.

`ExtractionCheckpoints` registra il blocco successivo all'ultimo intervallo completato senza errori per la stessa configurazione. Il checkpoint viene rimosso dopo il completamento. I report di una ripresa indicano il blocco di ripartenza e contengono le operazioni di quella esecuzione.

## Misure e verifica

I tempi sono in millisecondi. Il report in `extractionReports` contiene i tempi di ricerca e recupero dei blocchi e delle transazioni, il numero di RPC di questa fase e il tempo complessivo. In `ExtractionMetrics` i tempi per transazione includono la preparazione e il worker. Il recupero dei batch è condiviso e viene misurato nel report. Alcune durate includono sottofasi, ad esempio le attese del provider nella decodifica. Sommarle tutte produrrebbe doppi conteggi. `memoryPeakMB` è il massimo RSS campionato nel singolo worker.

Da Backend, `npm test` esegue i test locali. Il test di integrazione è attivo solo con `ISOLATED_EXTRACTION_TEST=1`. Usa un server RPC simulato e scrive dati di prova in `Mainnet_DB` su MongoDB di loopback. Eseguirlo esclusivamente con un'istanza vuota e temporanea. In Docker si può condividere con il container di test lo spazio di rete di un MongoDB avviato con `--network none` e `--tmpfs /data/db`.
