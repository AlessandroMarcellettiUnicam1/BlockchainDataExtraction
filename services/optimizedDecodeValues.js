const { get } = require("mongoose");
const fs = require('fs');
let web3;
let mainContractName;
let contractCompiled;
let parsedCompiled;
let storageTypes = {};
let accessInfo = null;
let touchedSlots = new Set();

function normalizeSlot(slot) {
    const hex = String(slot).startsWith("0x") ? String(slot).slice(2) : String(slot);
    return hex.toLowerCase().padStart(64, "0");
}
/**
 * Classifica una variabile in base agli slot che la compongono:
 * "read" (solo SLOAD), "write" (solo SSTORE), "readwrite" (entrambi).
 * Restituisce undefined se non ci sono informazioni di accesso o nessuno slot è stato toccato da SLOAD/SSTORE.
 */
function classifyAccess(slots) {
    if (!accessInfo || !slots) return undefined;
    let read = false;
    let written = false;
    for (const slot of slots) {
        const key = normalizeSlot(slot);
        if (accessInfo.readSlots.has(key)) read = true;
        if (accessInfo.writtenSlots.has(key)) written = true;
    }
    if (read && written) return "readwrite";
    if (written) return "write";
    if (read) return "read";
    return undefined;
}
function tagSlots(result, slots) {
    if (Array.isArray(result)) result.forEach((r) => tagSlots(r, slots));
    else if (result && typeof result === "object") result._slots = slots;
}
function ensureHexPrefix(value) {
    if (value === undefined || value === null) return "0x";
    const stringValue = String(value);
    return stringValue.startsWith("0x") ? stringValue : "0x" + stringValue;
}
/**
 * Optimizes and decodes values from the given storage and contract data.
 *
 * @param {Object} sstore - The storage object.
 * @param {Object} contractTree - The contract tree structure.
 * @param {Array} shaTraces - An array of SHA traces.
 * @param {Object} functionStorage - The function storage object.
 * @param {string} functionName - The name of the function.
 * @param {string} mainContract - The main contract name.
 * @param {Object} web3Variable - The web3 instance.
 * @param {Object} contractCompiledPassed - The compiled contract object.
 * @param {{readSlots: Set<string>, writtenSlots: Set<string>}} [accessInfoPassed] - slot (64 hex senza 0x)
 *        letti da SLOAD e scritti da SSTORE; se presente ogni riga riceve `accessType` ("read" | "write" | "readwrite").
 * @returns {Promise<Array>} - A promise that resolves to an array of decoded values.
 */
async function optimizedDecodeValues(sstore, contractTree, shaTraces, functionStorage, functionName, mainContract, web3Variable, contractCompiledPassed, accessInfoPassed) {
    const safeShaTraces = (shaTraces && Array.isArray(shaTraces)) ? shaTraces : [];
    const rawFunctionStorage = (functionStorage && typeof functionStorage === 'object') ? functionStorage : {};
    // le chiavi di functionStorage lette durante la decodifica di una variabile sono gli slot che la compongono
    // (slot base, slot derivati da keccak, blocchi di stringa): servono a classificare la variabile
    touchedSlots = new Set();
    const safeFunctionStorage = new Proxy(rawFunctionStorage, {
        get(target, key, receiver) {
            if (typeof key === "string") touchedSlots.add(key);
            return Reflect.get(target, key, receiver);
        }
    });
    accessInfo = accessInfoPassed && accessInfoPassed.readSlots && accessInfoPassed.writtenSlots ? accessInfoPassed : null;

    web3 = web3Variable;
    if (contractCompiled !== contractCompiledPassed) parsedCompiled = undefined;
    contractCompiled = contractCompiledPassed;
    mainContractName = mainContract
    // dimensioni dei tipi, servono per estrarre le variabili che condividono uno slot
    storageTypes = (contractCompiled && getMainContractCompiled(mainContractName)?.storageLayout?.types) || {};
    let shatracesProcessed = new Set();
    let resultOfPreprocessing = []

    const hasStorageKeys = Object.keys(rawFunctionStorage).length > 0;
    const hasTraces = safeShaTraces.length > 0;

    if (hasStorageKeys || hasTraces) {
        decodeComplexData(safeShaTraces, contractTree, functionName,safeFunctionStorage, mainContract, shatracesProcessed, resultOfPreprocessing)
        //tiro fuori che cosa ho dentro il function storage in base agli slot di memori che leggo 
        
        // Separate found and missing keys
        let result = decodingSimpleStorage(mainContract, safeFunctionStorage, shatracesProcessed, contractTree, functionName, resultOfPreprocessing)
        if (!result || !Array.isArray(result)) return [];
        
        result=result.filter(item => item !== undefined);
        result = result.map(obj => {
            const { name, value, decodedValue, slot, offset, contentSlot, _slots, ...rest } = obj;
            const accessType = classifyAccess(_slots);

            return {
                ...rest,
                variableName: name,
                variableRawValue: value,
                variableValue: decodedValue,
                ...(accessType && { accessType })
            };
        });
        const expandedResult = result.flatMap(obj => {
            if (Array.isArray(obj.variableValue)) {
                return obj.variableValue.map((value, i) => ({
                    ...obj,
                    variableName: `${obj.variableName}_${i}`,
                    variableRawValue: Array.isArray(obj.variableRawValue) ? obj.variableRawValue[i] : obj.variableRawValue,
                    variableValue: value
                }));
            }
            return obj;
        });

        // le struct non hanno un valore proprio: vanno scomposte nei membri prima del filtro
        result = removeStructFormOutput(expandedResult)
            .filter(obj => obj.variableRawValue !== undefined && obj.variableValue !== undefined);
        result = removeDuplicate(result);

        return result;
    }

    return [];
}
function decodeComplexData(shaTraces, contractTree, functionName,functionStorage, mainContract, shatracesProcessed, resultOfPreprocessing) {
    for (const shatrace of shaTraces) {
        if (shatrace.hexStorageIndex) {
            let slotNumber = web3.utils.hexToNumber(ensureHexPrefix(shatrace.hexStorageIndex));
            if (slotNumber < 300 && !shatracesProcessed.has(shatrace.finalKey)) {
                let variabilePerSlot = getContractVariable(slotNumber, contractTree, functionName, mainContract)[0];

                //shatraceProcessed lo passo anche al read complex data perchè vado ad inserirci tutte quelle chiavi che ottengo
                //durante magari l'estrazioni di una stringa
                //dove nella shatrace trovo un solo elemento mentre nel funcitonstorage trovo tutte le chiavi complesse che contengono la stringa
                if (variabilePerSlot) {
                    touchedSlots.clear();
                    let resultreadComplexData = readComplexData(variabilePerSlot, shatrace, functionStorage, shatracesProcessed, shaTraces)
                    tagSlots(resultreadComplexData, [...touchedSlots, shatrace.finalKey])
                    if (resultreadComplexData.length != undefined) {
                        resultreadComplexData.forEach((e) => {
                            resultOfPreprocessing.push(e)
                        })
                    } else {
                        resultOfPreprocessing.push(resultreadComplexData)
                    }
                    shatracesProcessed.add(shatrace.finalKey);
                    shatracesProcessed.add(shatrace.hexStorageIndex)
                }



            } else {
                shatracesProcessed.add(shatrace.finalKey);
            }
        }
    }
}
function decodingSimpleStorage(mainContract,functionStorage,shatracesProcessed,contractTree,functionName,resultOfPreprocessing){
    let mainContractCompiled = getMainContractCompiled(mainContract);
    for (const storageKey in functionStorage) {
        // normalizzazione
        let cleanStorageKey = storageKey;
        if (cleanStorageKey.startsWith("0x")) {
            cleanStorageKey = cleanStorageKey.slice(2);
        }

        if (!shatracesProcessed.has(storageKey) && web3.utils.hexToNumber(ensureHexPrefix(cleanStorageKey)) < 9999999) {
            const slotNumber = web3.utils.hexToNumber(ensureHexPrefix(cleanStorageKey));
            const variablePerSlot = getContractVariable(slotNumber, contractTree, functionName, mainContract);
            const isSharedSlot = variablePerSlot.length > 1;
            const variables = isSharedSlot ? variablePerSlot : [variablePerSlot[0]];
            variables.forEach((e) => {
                if (e) {
                    const word = functionStorage[e.contentSlot];
                    e.value = isSharedSlot ? extractFromSlot(word, e) : word;
                    e._slots = [e.contentSlot];
                    resultOfPreprocessing.push(e);
                }
            });
        }
    }
    let result = [];
    resultOfPreprocessing.forEach((element) => {
        let resultElement = decodeValue(element, functionStorage, mainContractCompiled);
        result.push(resultElement)

    })
    return result;
}
function removeDuplicate(result){
    let uniqueResults = [];
    const seen = new Set();

    result.forEach((element) => {
        const key =element.type+element.variableName+element.variableRawValue+element.variableValue;
        if (!seen.has(key)) {
            seen.add(key);
            uniqueResults.push(element);
        }
    });
    return uniqueResults;
}
function removeStructFormOutput(result){
    let outputResult=[]
    result.forEach((element)=>{
        if(element.type?.includes("struct") && Array.isArray(element.element)){
            extractElementFromStruct(element.element,element.variableName||"",element.type,outputResult,element.accessType);
        }else{
            outputResult.push(element);

        }
    })
    return outputResult;
}
// il nome di ogni riga è il percorso del membro: variabile_membro[_membroAnnidato][_indice]
function extractElementFromStruct(members,prefix,structType,outputResult,parentAccessType){
    members.forEach((e)=>{
        const variableName=prefix+"_"+e.label;
        // ogni membro ha il proprio slot; se non è classificabile eredita il tipo di accesso della struct
        const accessType=(e.contentSlot&&classifyAccess([e.contentSlot]))||parentAccessType;
        const accessField=accessType?{accessType}:{};
        if(Array.isArray(e.element)){
            extractElementFromStruct(e.element,variableName,e.type,outputResult,accessType);
        }else if(Array.isArray(e.decodedValue)){
            e.decodedValue.forEach((arrayElement,i)=>{
                outputResult.push({
                    type:structType+"_"+e.type,
                    variableName:variableName+"_"+i,
                    variableRawValue:Array.isArray(e.value)?e.value[i]:e.value,
                    variableValue:arrayElement,
                    ...accessField
                })
            })
        }else{
            outputResult.push({
                type:structType+"_"+e.type,
                variableName,
                variableRawValue:e.value,
                variableValue:e.decodedValue,
                ...accessField
            })
        }
    })
}



/**
 * Reads complex data based on the type of the variable.
 * 
 *
 * @param {Object} variable - The variable object containing type and contentSlot.
 * @param {Object} shaTraces - The SHA traces object.
 * @param {Object} functionStorage - The function storage object.
 * @param {Object} shatracesProcessed - The processed SHA traces object.
 * @returns {Object} - The processed variable with its value.
 */
function readComplexData(variable, shaTraces, functionStorage,shatracesProcessed,arrayShaTrace){
    let variableType=variable.type.split("(")[0];
    // let variableType=variable.type;
    if(variableType.includes("struct")){
        return readStructFromComplexData(variable,shaTraces,functionStorage,shatracesProcessed,arrayShaTrace);
    }else if (variableType.includes("mapping")){
        return readMapping(variable,shaTraces,functionStorage,shatracesProcessed,arrayShaTrace);
    }else if(variableType.includes("array")){
        return readArray(variable,shaTraces,functionStorage,shatracesProcessed,arrayShaTrace);
    }else if (variableType.includes("string")){
        return readString(variable,shaTraces,functionStorage,shatracesProcessed,arrayShaTrace);
    }else{
        variable.value=extractFromSlot(functionStorage[variable.contentSlot],variable);
        return variable;
    }
}
function extractComplexKey(variable, shaTraces, functionStorage,shatracesProcessed,arrayShaTrace){
    // Il primo livello del mapping va risolto con la shatrace corrente: se più chiavi dello stesso
    // mapping vengono scritte (es. _balances[from] e _balances[to]) cercare la prima shatrace con
    // lo stesso slot restituirebbe sempre la stessa chiave. I livelli successivi (mapping annidati)
    // si risolvono cercando la shatrace il cui hexStorageIndex è lo slot appena calcolato.
    const used = new Set();
    let current = (shaTraces && shaTraces.hexStorageIndex === variable.contentSlot) ? shaTraces : undefined;
    while (true) {
        if (!current) {
            current = arrayShaTrace.find(t => !used.has(t) && t.hexStorageIndex === variable.contentSlot);
        }
        if (!current) break;
        used.add(current);
        let concatKey="0x"+current.hexKey+current.hexStorageIndex;
        variable.contentSlot=web3.utils.keccak256(concatKey).slice(2);
        current = undefined;
    }
    if(functionStorage[variable.contentSlot]){
        variable.value=functionStorage[variable.contentSlot];
    }
    return variable;
}
/**
 * Reads and processes a structured variable from complex data.
 *
 * @param {Object} variable - The variable object containing slot and contentSlot information.
 * @param {Array} shaTraces - An array of SHA traces.
 * @param {Object} functionStorage - The storage object for functions.
 * @param {Array} shatracesProcessed - An array to store processed SHA traces.
 * @returns {Object} The processed variable with its elements.
 */
function readStructFromComplexData(variable, shaTraces, functionStorage,shatracesProcessed,arrayShaTrace){
    let members=getStructMembersByVariable(variable,contractCompiled);
    // if(Number(variable.slot)!==web3.utils.hexToNumber(ensureHexPrefix(variable.contentSlot))){
    //     variable.contentSlot=web3.utils.padLeft( web3.utils.numberToHex(variable.slot).slice(2),64);        
    // }
    variable.element=[];
    members.forEach((element)=>{
        let slotElementStruct;
        if(web3.utils.hexToNumber(ensureHexPrefix(variable.contentSlot))>9999999){
            slotElementStruct=BigInt(element.slot)+web3.utils.hexToNumber(ensureHexPrefix(variable.contentSlot))
        }else{
            slotElementStruct=BigInt(element.slot)+BigInt(variable.slot);
        }
        element.slot=slotElementStruct;
        element.contentSlot=web3.utils.padLeft( web3.utils.numberToHex(slotElementStruct).slice(2),64);
        shatracesProcessed.add(element.contentSlot);
        element=readComplexData(element,shaTraces,functionStorage,shatracesProcessed,arrayShaTrace)
        if(element) variable.element.push(element) // undefined per i tipi non supportati
    })
    return variable;
}

//Function fro decoding mapping 
//viene codificata la chiave e poi lo slot
/**
 * Reads and processes the mapping variable based on its type.
 *
 * @param {Object} variable - The variable object containing type and other properties.
 * @param {Object} shaTraces - An object containing hexKey and hexStorageIndex.
 * @param {Object} functionStorage - An object containing storage data.
 * @param {Object} shatracesProcessed - An object to store processed traces.
 * @returns {Object} - The processed variable with updated contentSlot and value.
 */
function readMapping(variable,shaTraces ,functionStorage,shatracesProcessed,arrayShaTrace){
    variable.type=variable.type.replace("t_mapping(","");
    variable.type=variable.type.slice(0,-1);
    let temp=variable.type.split(",");
    variable.type=variable.type.replace(temp[0]+",","");
    // variable.type=variable.type.split("t_mapping(")[1];
    if(!variable.type.includes("t_mapping")){
        if(variable.type.includes(",")){
            let temp=variable.type.split(",");
            variable.type=variable.type.replace(temp[0]+",","");
        }
        if(variable.type.includes("array")){
            let keyConcat="0x"+shaTraces.hexKey+shaTraces.hexStorageIndex;
            let slotKey=web3.utils.keccak256(keyConcat).slice(2);
            variable.contentSlot=slotKey;
            return readComplexData(variable,shaTraces ,functionStorage,shatracesProcessed,arrayShaTrace);
        }else if(variable.type.includes("string")){
            let keyConcat="0x"+shaTraces.hexKey+shaTraces.hexStorageIndex;
            let slotKey=web3.utils.keccak256(keyConcat).slice(2);
            variable.contentSlot=slotKey;
            return readComplexData(variable,shaTraces ,functionStorage,shatracesProcessed,arrayShaTrace);
        }else if (variable.type.includes("struct")){
            extractComplexKey(variable, shaTraces, functionStorage,shatracesProcessed,arrayShaTrace)
            // variable.type=variable.type.slice(0,-1);
            // let keyConcat="0x"+shaTraces.hexKey+shaTraces.hexStorageIndex;
            // let slotKey=web3.utils.keccak256(keyConcat).slice(2);
            // variable.contentSlot=slotKey;
            return readComplexData(variable,shaTraces ,functionStorage,shatracesProcessed,arrayShaTrace);
        }else{
            extractComplexKey(variable, shaTraces, functionStorage,shatracesProcessed,arrayShaTrace)
            return variable;
        }
    }else{
        return readComplexData(variable,shaTraces ,functionStorage,shatracesProcessed,arrayShaTrace);
    }
}


/**
 * Reads a string from the function storage based on the provided variable and shaTraces.
 *
 * @param {Object} variable - The variable object containing the contentSlot and value.
 * @param {Object} shaTraces - The shaTraces object containing the finalKey.
 * @param {Object} functionStorage - The storage object containing the function data.
 * @param {Array} shatracesProcessed - The array to store processed shaTraces.
 * @returns {Object} The updated variable object with the read string value.
 */
function readString (variable,shaTraces ,functionStorage,shatracesProcessed,arrayShaTrace) {
    if(functionStorage[shaTraces.finalKey] !== web3.utils.padLeft("0", 64)&& functionStorage[variable.contentSlot] &&web3.utils.hexToNumber(ensureHexPrefix(functionStorage[variable.contentSlot]))<9999999){
        let stringLength=web3.utils.hexToNumber(ensureHexPrefix(functionStorage[variable.contentSlot]));
        let slotDiff = stringLength % 64;
        let slotUsed = (stringLength - slotDiff) / 64;
        if (slotDiff > 0) {
            slotUsed = slotUsed + 1;
        }
        let listOfBlock = "";
        let startString = web3.utils.keccak256(ensureHexPrefix(variable.contentSlot)).slice(2);
        for (let i = 0; i < slotUsed; i++) {
            let num = web3.utils.hexToNumber(ensureHexPrefix(startString));
            let bigNumberindex = BigInt(i);
            num = num + bigNumberindex;
            let slotResult = web3.utils.numberToHex(num).substring(2);
            shatracesProcessed.add(slotResult);
            listOfBlock = listOfBlock + (functionStorage[slotResult]);
        }
        variable.value=listOfBlock;
        return variable;
    }else{
        if(functionStorage[variable.contentSlot]){
            variable.value=functionStorage[variable.contentSlot];
        }
        return variable;
    }
}

/**
 * Reads an array based on the variable type and processes it accordingly.
 *
 * @param {Object} variable - The variable object containing type and contentSlot information.
 * @param {Array} shaTraces - An array of SHA traces.
 * @param {Object} functionStorage - An object containing function storage data.
 * @param {Array} shatracesProcessed - An array to store processed SHA traces.
 * @returns {Array|Object} - The processed array based on the variable type.
 */
function readArray(variable,shaTraces ,functionStorage,shatracesProcessed,arrayShaTrace){
    variable.arrayLength=functionStorage[variable.contentSlot];
    if(variable.type.includes("uint")){
        if(variable.type.includes("dyn")){
            return readUintArrayDynamic(variable,shaTraces,functionStorage,shatracesProcessed);
        }else{
            return readUintArray(variable,shaTraces,functionStorage,shatracesProcessed);
        }
    }else if(variable.type.includes("bytes")){
        if(variable.type.includes("dyn")){
            return readBytesArrayDynamic(variable,shaTraces,functionStorage,shatracesProcessed);
        }else{
            return readBytesArray(variable,shaTraces,functionStorage,shatracesProcessed);
        }
    }else{
        if(variable.type.includes("dyn")){
            return readArrayComplexDyn(variable,shaTraces,functionStorage,shatracesProcessed,arrayShaTrace);
        }else{
            return readArrayComplexStatic(variable,shaTraces,functionStorage,shatracesProcessed);
        }  
    }
}

function readArrayComplexStatic(variable,shaTraces,functionStorage,shatracesProcessed){
    console.log("readArrayComplexStatic")
}
function readArrayComplexDyn(variable,shaTraces,functionStorage,shatracesProcessed,arrayShaTrace){
    variable.type=variable.type.split("t_array(")[1];
    variable.type=variable.type.split(")dyn_storage")[0];
    if(variable.type.includes("string")){
        variable.contentSlot=shaTraces.finalKey;
        return readStringArray(variable,shaTraces,functionStorage,shatracesProcessed);
    }else if(variable.type.includes("struct")){
        let keyslot=web3.utils.keccak256(ensureHexPrefix(variable.contentSlot)).slice(2);
        if(shaTraces.indexSum===undefined){
            shatracesProcessed.add(keyslot)
            variable.contentSlot=keyslot
            return readStructFromDynamicArary(variable,shaTraces,functionStorage,shatracesProcessed,arrayShaTrace)
            // variable.slot=web3.utils.hexToNumber(ensureHexPrefix(keyslot));
        }else{
            let keySlotToNumber=web3.utils.hexToNumber(ensureHexPrefix(keyslot));
            let keyResult=web3.utils.numberToHex(keySlotToNumber+BigInt(shaTraces.indexSum)).slice(2);
            shatracesProcessed.add(keyResult)
            variable.contentSlot=keyResult
            variable.slot=web3.utils.numberToHex("0x"+keyResult);
        }
        return readComplexData(variable,shaTraces,functionStorage,shatracesProcessed,arrayShaTrace);
    }
    
}
//Sto leggendo una struttura che proviene da una array dinamico 
/* siccome nello storage trovo solo il contenuto dell'ultimo elemento che mi viene modificato 
Se ad esempio l'array ha la lunghezza = 3 io calcolo lo slot poi devo fare slot+length per trovare l'ultimo elemento
Nel caso di una struttura non è una semplice somme della lunghezza ma devo considerare la dimensione della struttura
Se la struttura è composta da 9 elementi (semplici) salterò non di length e basta ma di 9* lenght.
*/
function readStructFromDynamicArary(variable,shaTraces,functionStorage,shatracesProcessed,arrayShaTrace){
    // lunghezza dell'array non presente nello storage della chiamata: nessun elemento decodificabile
    if(!variable.arrayLength){
        variable.element=[];
        return variable;
    }
    let members=getStructMembersByVariable(variable,contractCompiled);
    // if(Number(variable.slot)!==web3.utils.hexToNumber(ensureHexPrefix(variable.contentSlot))){
    //     variable.contentSlot=web3.utils.padLeft( web3.utils.numberToHex(variable.slot).slice(2),64);        
    // }
    variable.element=[];
    members.forEach((element)=>{
        let slotElementStruct;
        
        if(web3.utils.hexToNumber(ensureHexPrefix(variable.contentSlot))>9999999){
            // gli slot per elemento non coincidono col numero di membri (membri impacchettati o su più slot)
            const slotsPerElement=getTypeSlots(variable.type) ?? members.length;
            const slotToReach=(BigInt(ensureHexPrefix(variable.arrayLength))-1n)*BigInt(slotsPerElement);
            slotElementStruct=(BigInt(element.slot)+slotToReach)+web3.utils.hexToNumber(ensureHexPrefix(variable.contentSlot))
        }
        element.slot=slotElementStruct;
        element.contentSlot=web3.utils.padLeft( web3.utils.numberToHex(slotElementStruct).slice(2),64);
        shatracesProcessed.add(element.contentSlot);
        element=readComplexData(element,shaTraces,functionStorage,shatracesProcessed,arrayShaTrace)
        if(element) variable.element.push(element) // undefined per i tipi non supportati
    })
    return variable;
}
//siccome sono in un array è diverso dalla variabile singola
function readStringArray(variable,shaTraces ,functionStorage,shatracesProcessed){
    if(functionStorage[shaTraces.finalKey] !== web3.utils.padLeft("0", 64) && web3.utils.hexToNumber(ensureHexPrefix(functionStorage[variable.contentSlot]))<9999999){
        let stringLength=web3.utils.hexToNumber(ensureHexPrefix(functionStorage[variable.contentSlot]));
        let slotDiff = stringLength % 64;
        let slotUsed = (stringLength - slotDiff) / 64;
        if (slotDiff > 0) {
            slotUsed = slotUsed + 1;
        }
        let listOfBlock = "";
        let startString = web3.utils.keccak256(ensureHexPrefix(shaTraces.finalKey)).slice(2);
        for (let i = 0; i < slotUsed; i++) {
            let num = web3.utils.hexToNumber(ensureHexPrefix(startString));
            let bigNumberindex = BigInt(i);
            num = num + bigNumberindex;
            let slotResult = web3.utils.numberToHex(num).substring(2);
            shatracesProcessed.add(slotResult);
            listOfBlock = listOfBlock + (functionStorage[slotResult]);
        }
        variable.value=listOfBlock;
        return variable;
    }else{
        variable.value=functionStorage[variable.contentSlot];
        return variable;
    }
}

function readBytesArrayDynamic(variable,shaTraces ,functionStorage,shatracesProcessed){
    if(variable.type.includes("32")){
        let keyOfSlot=web3.utils.keccak256(ensureHexPrefix(variable.contentSlot));
        variable.value=[];
        if(shaTraces.indexSum==undefined){
            shatracesProcessed.add(keyOfSlot)
            variable.value.push(functionStorage[keyOfSlot.slice(2)]);
        }else{
            let keySlotToNumber=web3.utils.hexToNumber(keyOfSlot);
            let keyResult=web3.utils.numberToHex(keySlotToNumber+BigInt(shaTraces.indexSum)).slice(2);
            shatracesProcessed.add(keyResult)
            variable.value.push(functionStorage[keyResult]);
        }
        return variable;
    }else{
        return decodeOptimizeDynamicArray(variable,shaTraces ,functionStorage,shatracesProcessed);
    }
}

function readUintArrayDynamic(variable,shaTraces ,functionStorage,shatracesProcessed){
    if(variable.type.includes("256")){
        if(functionStorage[variable.contentSlot]){
            let keyOfSlot=web3.utils.keccak256(ensureHexPrefix(variable.contentSlot));
            variable.value=[];
            if(shaTraces.indexSum==undefined){
                if(web3.utils.hexToNumber(ensureHexPrefix(variable.arrayLength))>0){
                    for(let i=0;i<web3.utils.hexToNumber(ensureHexPrefix(variable.arrayLength));i++){
                        let keySlot=web3.utils.numberToHex(web3.utils.hexToNumber(keyOfSlot)+BigInt(i)).slice(2);
                        shatracesProcessed.add(keySlot)
                        variable.value.push(functionStorage[keySlot]);
                    }
                }else{
                    shatracesProcessed.add(keyOfSlot)
                    variable.value.push(functionStorage[keyOfSlot.slice(2)]);
                }
            }else{
                let keySlotToNumber=web3.utils.hexToNumber(keyOfSlot);
                let keyResult=web3.utils.numberToHex(keySlotToNumber+BigInt(shaTraces.indexSum)).slice(2);
                shatracesProcessed.add(keyResult)
                variable.value.push(functionStorage[keyResult]);
            }
        }
        return variable;
    }else{
        return decodeOptimizeDynamicArray(variable,shaTraces ,functionStorage,shatracesProcessed);
    }
}
function decodeOptimizeDynamicArray(variable,shaTraces ,functionStorage,shatracesProcessed){
    if(variable.type.includes("uint")){
       return decodeOptimizeUintDynamicArray(variable,shaTraces ,functionStorage,shatracesProcessed);
    }else if(variable.type.includes("bytes")){
        return decodeOptimizeBytesDynamicArray(variable,shaTraces ,functionStorage,shatracesProcessed);
    }
   
}
function decodeOptimizeBytesDynamicArray(variable,shaTraces ,functionStorage,shatracesProcessed){
    let result=[];
    let keySlot=web3.utils.keccak256(ensureHexPrefix(variable.contentSlot)).slice(2);
    variable.value=functionStorage[keySlot]
    let typeSize=parseInt(variable.type.split(")")[0].split("bytes")[1]);
    // lo slot con la lunghezza può non essere stato toccato dalla chiamata: array non decodificabile
    if(!functionStorage[variable.contentSlot] || !variable.value){
        variable.value=[];
        return variable;
    }
    let arrayLength=web3.utils.hexToNumber(ensureHexPrefix(functionStorage[variable.contentSlot]));
    let charsForElement = typeSize *2;
    const slotLength = 64;
    for (let i=0;i<arrayLength;i++){
        let startOfTheElement = slotLength - (i*charsForElement);
        let endOfTheElement = startOfTheElement - charsForElement;
        let valueExatracted = variable.value.slice(endOfTheElement,startOfTheElement);
        let valuePadded=web3.utils.padLeft(valueExatracted,64);
        result.push(valuePadded);
    }
    variable.value=result;
    return variable
}
function decodeOptimizeUintDynamicArray(variable,shaTraces ,functionStorage,shatracesProcessed){
    let result=[];
    let keySlot=web3.utils.keccak256(ensureHexPrefix(variable.contentSlot)).slice(2);
    variable.value=functionStorage[keySlot]
    let typeSize=parseInt(variable.type.split(")")[0].split("uint")[1]);
    // lo slot con la lunghezza può non essere stato toccato dalla chiamata: array non decodificabile
    if(!functionStorage[variable.contentSlot] || !variable.value){
        variable.value=[];
        return variable;
    }
    let arrayLength=web3.utils.hexToNumber(ensureHexPrefix(functionStorage[variable.contentSlot]));
    let charsForElement = typeSize / 4;
    const slotLength = 64;
    for (let i=0;i<arrayLength;i++){
        let startOfTheElement = slotLength - (i*charsForElement);
        let endOfTheElement = startOfTheElement - charsForElement;
        let valueExatracted = variable.value.slice(endOfTheElement,startOfTheElement);
        let valuePadded=web3.utils.padLeft(valueExatracted,64);
        result.push(valuePadded);
    }
    variable.value=result;
    return variable
}
function readUintArray(variable,shaTraces,functionStorage,shatracesProcessed){
    variable.value=undefined;
    return variable;
}

//i valori primitivi li posso dividere in primitivi completi o partiziali 
//i parziali sono gli array 
//i mapping li posso escludere perché nella decodifica prendo direttamente il valore del mapping 

function decodeValue(variable,functionStorage,contractCompiled){
    //take the first type 
    if(!variable.type.includes("(") || variable.type.includes("t_contract")){
        variable.decodedValue=decodePrimitive(variable,functionStorage);
        return variable;
    }else{
        //se trovo una parantesi mi trovo in un caso di decodifica parziale
        return decodePartialPrimitive(variable,functionStorage,contractCompiled);
    }
}
/**
 * Number solo se il valore è rappresentabile esattamente, altrimenti stringa decimale
 * (Number() oltre 2^53 arrotonda e produce notazione esponenziale).
 */
function uintToValue(hexValue){
    const number = BigInt(ensureHexPrefix(hexValue));
    return number <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(number) : number.toString();
}
function decodePrimitive(variable,functionStorage){
    let type=variable.type;
    try{

        if(variable.value){
        let value = variable.value;
        if (type.includes("uint256")) {
            // uint256 salvato come stringa decimale estesa: Number() perderebbe
            // precisione e produrrebbe notazione esponenziale (es. 5e+25)
            return BigInt(ensureHexPrefix(value)).toString();
        } else if (type.includes("uint")) {
            return uintToValue(value);
        } else if (type.includes("bool")) {
            return web3.eth.abi.decodeParameter("bool", ensureHexPrefix(value));
        } else if (type.includes("bytes")) {
            // return JSON.stringify(web3.utils.hexToBytes("0x" + value)).replace("\"", "");
            return "0x"+value;
    
        } else if (type.includes("address")) {
            return "0x" + value.slice(-40);
        } else if (type.includes("enum")) {
            let bigIntvalue = web3.eth.abi.decodeParameter("uint256", ensureHexPrefix(value));
            return Number(bigIntvalue);
        }else if (type.includes("string")) {
            return web3.utils.hexToAscii(ensureHexPrefix(value)).replace(/\0/g, '');
        }
        return value;
        }else{
            return undefined
        }
    }catch(err){
        console.log(`error in the extraction of the value: ${variable.label || variable.variableName} type=${type} value=${JSON.stringify(variable.value)} -> ${err.message}`);
        return undefined;
    }
}


//funzione per tirare fuori i valori da un array 
function decodePartialPrimitive(variable,functionStorage,contractCompiled){
    let type=variable.type.split("(")[0];
    // let type=variable.type;
    if (type.includes("enum")) {
        let value = variable.value;
        if (value === undefined) return variable;
        let bigIntvalue = web3.eth.abi.decodeParameter("uint256", ensureHexPrefix(value));
        return Number(bigIntvalue);
    }else if (type.includes("array")){
        return decodeArray(variable,functionStorage);
    }else if(type.includes("struct")){
        return readStruct(variable,functionStorage,contractCompiled);
    }
}
function readStruct(variable,functionStorage,contractCompiled){
    // if(Number(variable.slot)!==web3.utils.hexToNumber(ensureHexPrefix(variable.contentSlot))){
    //     variable.contentSlot=web3.utils.padLeft( web3.utils.numberToHex(variable.slot).slice(2),64);        
    // }
    if(variable.element){
        variable.element.forEach((element)=>{
            if(element.value){
                element=decodeValue(element,functionStorage,contractCompiled);
            }else if(element.type.includes("(")){
                element=decodeValue(element,functionStorage,contractCompiled);
            }
        })
        return variable
    }else{
        let members=getStructMembersByVariable(variable,contractCompiled);
        variable.element=[];
        members.forEach((element)=>{
            // Number(variable.slot)
            let slotElementStruct=Number(element.slot)+web3.utils.hexToNumber(ensureHexPrefix(variable.contentSlot));
            element.slot=slotElementStruct;
            element.contentSlot=web3.utils.padLeft( web3.utils.numberToHex(slotElementStruct).slice(2),64);
            if(functionStorage[element.contentSlot]){
                element.value=extractFromSlot(functionStorage[element.contentSlot],element);
                variable.element.push(element);
            }
            // if(slotElementStruct===Number(web3.utils.hexToNumber(ensureHexPrefix(variable.contentSlot))) ){
            //     variable.type=element.type;
            //     variable.memberName=element.label;   
            // }
        })
        return decodeValue(variable,functionStorage,contractCompiled);

    }
}
function decodeArray(variable,functionStorage){
    if(variable.value===undefined) return variable;
    if(variable.type.includes("uint")){
        if(variable.type.includes("dyn")){
            return decodeUintArrayDynamic(variable,functionStorage);
        }else{
            return decodeUintArray(variable,functionStorage);
        }
    }
    if(variable.type.includes("bytes")){
        if(variable.type.includes("dyn")){
            return decodeBytesArrayDynamic(variable,functionStorage);
        }else{
            return decodeBytesArray(variable,functionStorage);
        }
    }else{
        return decodeOtherTypeArray(variable,functionStorage);
    }
    
}
function decodeOtherTypeArray(variable,functionStorage){
    if(variable.value.length!==undefined){
        variable.decodedValue=decodePrimitive(variable,functionStorage);
        return variable;
    }else{
        variable.decodedValue=[];
        variable.value.forEach((element)=>{
            // resultVariable.value="";
            // resultVariable.value=element;
            variable.decodedValue.push(decodePrimitive({type:variable.type,value:element},functionStorage));
        }) 
        return variable;
    }
}
function decodeBytesArrayDynamic(variable,functionStorage){
    variable.decodedValue=[];
    variable.value.forEach((element)=>{
        variable.decodedValue.push(decodePrimitive({type:variable.type,value:element},functionStorage));
    }) 
    return variable;
    
}
function decodeBytesArray(variable,functionStorage){
    if(variable.type.includes("32")){
        variable.decodedValue="0x"+variable.value;
        return variable;
    }else{
        let typeSize=parseInt(variable.type.split(")")[0].split("bytes")[1]);
        let arrayLength=parseInt(variable.type.split(")")[1].split("_storage")[0]);
        let result=[];
        let charsForElement = typeSize * 2;
        const slotLength = 64;
        variable.decodedValue=[];
        for (let i=0;i<arrayLength;i++){
            let startOfTheElement = slotLength - (i*charsForElement);
            let endOfTheElement = startOfTheElement - charsForElement;
            let valueExatracted = variable.value.slice(endOfTheElement,startOfTheElement);
            let valuePadded=web3.utils.padLeft(valueExatracted,64);
            variable.decodedValue.push("0x"+valuePadded);
        }
        return variable;

    }
    
}

function decodeUintArray(variable,functionStorage){
    if(variable.type.includes("256")){
        if(variable.value==undefined){
            return variable;
        }
        variable.decodedValue=BigInt(ensureHexPrefix(variable.value)).toString();
        return variable
    }else{
        let typeSize=parseInt(variable.type.split(")")[0].split("uint")[1]);
        let arrayLength=parseInt(variable.type.split(")")[1].split("_storage")[0]);
        let result=[];
        variable.decodedValue=[];
        let charsForElement = typeSize / 4;
        const slotLength = 64;
        for (let i=0;i<arrayLength;i++){
            let startOfTheElement = slotLength - (i*charsForElement);
            let endOfTheElement = startOfTheElement - charsForElement;
            let valueExatracted = variable.value.slice(endOfTheElement,startOfTheElement);
            let valuePadded=web3.utils.padLeft(valueExatracted,64);
            variable.decodedValue.push(uintToValue(valuePadded));
        }
        return variable;
    }
}
//decode uintArrayDynamic
function decodeUintArrayDynamic(variable,functionStorage){
        variable.decodedValue=[];
        if(Array.isArray(variable.value)){
        variable.value.forEach((element)=>{
            if(element){
                variable.decodedValue.push(decodePrimitive({type:variable.type,value:element},functionStorage));
            }
        }) 
        }else{
            variable.decodedValue=decodePrimitive({type:variable.type,value:variable.value},functionStorage);
        }
        return variable;
}

function getContractVariable(slotIndex, contractTree, functionName, mainContract) {
    let contractVariables = [];
    for (const contractId in contractTree) {
        if (contractTree[contractId].name === mainContract && contractTree[contractId].storage) {
            for (let i = 0; i < contractTree[contractId].storage.length; i++) {
                if (Number(contractTree[contractId].storage[i].slot) === Number(slotIndex)) {
                    let variable={
                        name:contractTree[contractId].storage[i].name,
                        type:contractTree[contractId].storage[i].type,
                        slot:contractTree[contractId].storage[i].slot,
                        offset:contractTree[contractId].storage[i].offset,
                        contentSlot:web3.utils.padLeft( web3.utils.numberToHex(Number(contractTree[contractId].storage[i].slot)).slice(2),64)
                    }
                    contractVariables.push(variable);
                } else if (i < contractTree[contractId].storage.length - 1) {
                    if (Number(contractTree[contractId].storage[i].slot) <= Number(slotIndex) && Number(contractTree[contractId].storage[i + 1].slot) > Number(slotIndex)) {
                        // contractVariables.push(contractTree[contractId].storage[i]);
                        let variable={
                            name:contractTree[contractId].storage[i].name,
                            type:contractTree[contractId].storage[i].type,
                            slot:contractTree[contractId].storage[i].slot,
                            offset:contractTree[contractId].storage[i].offset,
                            contentSlot:web3.utils.padLeft( web3.utils.numberToHex(Number(contractTree[contractId].storage[i].slot)).slice(2),64)
                        }
                        contractVariables.push(variable);
                    }
                }else if(contractVariables.length==0 && i==contractTree[contractId].storage.length-1){
                    // contractVariables.push(contractTree[contractId].storage[i]);
                    let variable={
                        name:contractTree[contractId].storage[i].name,
                        type:contractTree[contractId].storage[i].type,
                        slot:contractTree[contractId].storage[i].slot,
                        offset:contractTree[contractId].storage[i].offset,
                        contentSlot:web3.utils.padLeft( web3.utils.numberToHex(slotIndex).slice(2),64) 
                    }
                    if (variable.type.startsWith("t_struct")) {
                        const distance = Number(slotIndex) - Number(variable.slot);
                        // uno slot fuori dalla struct non le appartiene
                        if (!(distance >= 0 && distance < getTypeSlots(variable.type))) continue;
                        variable.contentSlot = web3.utils.padLeft(web3.utils.numberToHex(Number(variable.slot)).slice(2), 64);
                    }
                    contractVariables.push(variable);
                }
            }
        }
    }
    return contractVariables;
}


function getTypeSlots(type) {
    const bytes = Number(storageTypes[type]?.numberOfBytes);
    return bytes ? Math.ceil(bytes / 32) : undefined;
}

function getStructMembersByVariable(variable, mainContractCompiled) {
    let storageLayout;
    if(mainContractCompiled.storageLayout===undefined){
        storageLayout=getMainContractCompiled(mainContractName).storageLayout.storage;
    }else{
        storageLayout = mainContractCompiled.storageLayout.storage;
    }
    let members = [];
    storageLayout.forEach((item) => {
        let name=variable.name?variable.name:variable.label;
        if (item.label===name) {
            const structType = variable.type;
            const storageTypes = getMainContractCompiled(mainContractName).storageLayout.types;
            if(structType.includes("mapping")){
                let temp=structType.split(",")[1];
                let structInsideMapping=temp.substring(0,temp.length-1);
                for (const type in storageTypes) {
                    if (type===structInsideMapping) {
                        members= storageTypes[type].members;
                    }
                }
            }else{
                for (const type in storageTypes) {
                    if (type===structType) {
                        members = storageTypes[type].members;
                    }
                }
            }
        }else if(item.type===variable.type){
            const structType = variable.type;
            const storageTypes = getMainContractCompiled(mainContractName).storageLayout.types;
            if(structType.includes("mapping")){
                let temp=structType.split(",")[1];
                let structInsideMapping=temp.substring(0,temp.length-1);
                for (const type in storageTypes) {
                    if (type===structInsideMapping) {
                        members= storageTypes[type].members;
                    }
                }
            }else{
                for (const type in storageTypes) {
                    if (type===structType) {
                        members = storageTypes[type].members;
                    }
                }
            }
        }
    });
    // le struct annidate non corrispondono a nessuna variabile di primo livello: si cercano per tipo
    if (members.length === 0 && storageTypes[variable.type]?.members) {
        members = storageTypes[variable.type].members;
    }
    // Decoding writes absolute slots and values onto members. The cached solc
    // layout must keep its relative offsets for the next key or call frame.
    return members.map(member => ({ ...member }));
}

function getMainContractCompiled(mainContract) {
    const testContract = parsedCompiled ??= typeof contractCompiled === "string"
        ? JSON.parse(contractCompiled) : contractCompiled;
    if (!testContract?.contracts) return null;
    // il contratto può non essere il primo del file, e il file può avere un nome qualsiasi
    // (es. "contracts/real_latest.sol" e non "contract0")
    for (const file in testContract.contracts) {
        const found = testContract.contracts[file][mainContract];
        if (found) return found;
    }
    return null;
}

/**
 * Estrae dalla parola di 32 byte la porzione di una variabile.
 * Solidity impacchetta nello stesso slot più variabili piccole partendo dal byte meno
 * significativo: `offset` si conta quindi da destra, la dimensione viene dal layout di solc.
 * Il risultato è riportato a 64 caratteri, come una parola intera.
 * I tipi da 32 byte o più (o di dimensione sconosciuta) restituiscono la parola invariata.
 */
function extractFromSlot(word, variable) {
    const size = Number(storageTypes[variable.type]?.numberOfBytes);
    if (!word || !(size < 32)) return word;
    const hex = (word.startsWith("0x") ? word.slice(2) : word).padStart(64, "0");
    const end = 64 - Number(variable.offset || 0) * 2;
    return hex.slice(end - size * 2, end).padStart(64, "0");
}
function resetStorageDecoder() {
    web3 = mainContractName = contractCompiled = parsedCompiled = undefined;
    storageTypes = {};
    touchedSlots = new Set();
    accessInfo = null;
}

module.exports = { optimizedDecodeValues, resetStorageDecoder };
