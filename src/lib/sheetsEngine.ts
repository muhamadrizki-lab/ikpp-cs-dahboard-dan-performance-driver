import { Order, OrderType } from "../types.js";
import { mapCSStatus } from "./statusMapper.js";
import { deriveFreightTypes } from "./freightTypeLookup.js";

export const SPREADSHEET_ID = "1pavvP7EtzMvHiIhCP5X_aoTVP5nLkV03Vw_IV0iQkxU";
export const GID_POOLING = "1444994189";
export const GID_EXECUTED = "714297382";

export interface ColumnMapping {
  headerRowIndex?: number;
  idField?: string;
  typeField?: string;
  statusField?: string;
  customerField?: string;
  originField?: string;
  destinationField?: string;
  unitTypeField?: string;
  quantityField?: string;
  etaField?: string;
  lastUpdateCSField?: string;
  driverField?: string;
  vehiclePlateField?: string;
  statusRealtimeField?: string;
}

export interface FormulaRule {
  id: string;
  targetField: "status" | "type" | "lastUpdateCS" | "customNote";
  conditionType: "contains" | "equals" | "starts_with" | "is_not_empty" | "always";
  conditionValue: string;
  resultValue: string;
}

export function parseCSVRecords(csvText: string): string[][] {
  const records: string[][] = [];
  const len = csvText.length;
  let currentRecord: string[] = [];
  let parts: string[] = [];
  let cellStart = 0;
  let inQuotes = false;
  let hasNonEmpty = false;

  const flushCell = (endIdx: number) => {
    const raw =
      parts.length > 0
        ? parts.join("") + csvText.slice(cellStart, endIdx)
        : csvText.slice(cellStart, endIdx);
    const trimmed = raw.trim();
    if (trimmed.length > 0) hasNonEmpty = true;
    currentRecord.push(trimmed);
    parts = [];
  };

  for (let i = 0; i < len; i++) {
    const code = csvText.charCodeAt(i);

    if (code === 34) {
      // '"'
      if (i > cellStart) parts.push(csvText.slice(cellStart, i));
      if (inQuotes && csvText.charCodeAt(i + 1) === 34) {
        parts.push('"');
        i++;
      } else {
        inQuotes = !inQuotes;
      }
      cellStart = i + 1;
    } else if (code === 44 && !inQuotes) {
      // ','
      flushCell(i);
      cellStart = i + 1;
    } else if ((code === 13 || code === 10) && !inQuotes) {
      // '\r' or '\n'
      flushCell(i);
      if (code === 13 && csvText.charCodeAt(i + 1) === 10) {
        i++;
      }
      cellStart = i + 1;
      if (hasNonEmpty) {
        records.push(currentRecord);
      }
      currentRecord = [];
      hasNonEmpty = false;
    }
  }

  if (cellStart < len || parts.length > 0 || currentRecord.length > 0) {
    flushCell(len);
    if (hasNonEmpty) {
      records.push(currentRecord);
    }
  }

  return records;
}

export function parseCSV(csvText: string, customHeaderRowIndex?: number) {
  const records = parseCSVRecords(csvText);
  if (records.length === 0) return { headers: [], rows: [] };

  let dataStartIndex = 1;
  if (typeof customHeaderRowIndex === "number" && customHeaderRowIndex >= 0) {
    dataStartIndex = customHeaderRowIndex + 1;
  } else {
    for (let i = 0; i < Math.min(records.length, 10); i++) {
      const row = records[i];
      if (
        row &&
        row.some(
          (cell) =>
            /^sm-d\d+/i.test(cell) ||
            /^ord-\d+/i.test(cell) ||
            (cell.length > 3 && /^\d+$/.test(row[0]) && i > 0)
        )
      ) {
        dataStartIndex = i;
        break;
      }
    }
  }

  const maxCols = Math.max(...records.slice(0, dataStartIndex).map((r) => r.length));
  const combinedHeaders: string[] = [];

  for (let col = 0; col < maxCols; col++) {
    const parts: string[] = [];
    for (let r = 0; r < dataStartIndex; r++) {
      const val = records[r]?.[col];
      if (val && !parts.map((p) => p.toLowerCase()).includes(val.toLowerCase())) {
        parts.push(val.replace(/[\r\n]+/g, " ").trim());
      }
    }
    const headerName = parts.join(" ").trim() || `Kolom ${col + 1}`;
    combinedHeaders.push(headerName);
  }

  const rows: Record<string, string>[] = [];
  for (let i = dataStartIndex; i < records.length; i++) {
    const values = records[i].map((v) => v.replace(/^"|"$/g, "").trim());
    if (values.length === 0 || values.every((v) => !v)) continue;

    const rowObj: Record<string, string> = {};
    combinedHeaders.forEach((h, idx) => {
      const val = values[idx] || "";
      rowObj[h] = val;
    });
    // Store raw positional index helpers (__col_0, __col_1, etc.)
    values.forEach((val, idx) => {
      rowObj[`__col_${idx}`] = val;
    });
    rows.push(rowObj);
  }

  return { headers: combinedHeaders, rows };
}

export function resolveCSStatus(lastUpdateCS?: string): { status: "open" | "in_progress" | "done" | "cancel" } {
  const cs = (lastUpdateCS || "").trim().toUpperCase();

  if (
    !cs ||
    cs === "CANCEL CS" ||
    cs === "CANCEL OPR" ||
    cs === "CANCEL" ||
    cs.includes("CANCEL") ||
    cs.includes("BATAL") ||
    cs.includes("REJECT")
  ) {
    return { status: "cancel" };
  }

  if (
    cs === "ON JOB" ||
    cs.includes("ON JOB") ||
    cs.includes("JOB") ||
    cs.includes("IN TRANSIT") ||
    cs.includes("TRANSIT") ||
    cs.includes("ON TRIP") ||
    cs.includes("TRIP") ||
    cs.includes("WAITING TILA") ||
    cs.includes("TILA")
  ) {
    return { status: "in_progress" };
  }

  if (
    cs === "OPR PLANNING" ||
    cs === "WAITING BON MUAT" ||
    cs === "WAITING CONFIRM" ||
    cs.includes("PLANNING") ||
    cs.includes("BON MUAT") ||
    cs.includes("WAITING") ||
    cs.includes("CONFIRM") ||
    cs.includes("OPEN") ||
    cs.includes("QUEUE") ||
    cs.includes("UNALLOCATED")
  ) {
    return { status: "open" };
  }

  if (
    cs === "SHIPMENT FINISH" ||
    cs.includes("FINISH") ||
    cs.includes("DONE") ||
    cs.includes("COMPLETED") ||
    cs.includes("COMPLETE")
  ) {
    return { status: "done" };
  }

  return { status: "cancel" };
}

export function cleanVehiclePlate(val?: string): string {
  if (!val) return "";
  const cleaned = val.trim();
  const upper = cleaned.toUpperCase();
  if (
    !upper ||
    upper === "#N/A" ||
    upper === "N/A" ||
    upper === "-" ||
    upper === "NONE" ||
    upper === "NULL" ||
    upper === "UNMAPPED" ||
    upper === "NO UNIT" ||
    upper === "EMPTY" ||
    upper === "UNDEFINED" ||
    upper.includes("KOJA") ||
    upper.includes("NPCT") ||
    upper.includes("UTC") ||
    upper.includes("BSA") ||
    upper.includes("PDT") ||
    upper.includes("PORT") ||
    upper.includes("IKK") ||
    upper.includes("FULL TRUCKING") ||
    upper.includes("TRUCKING") ||
    upper.includes("SERVICE") ||
    upper.includes("TRAILER") ||
    upper.includes("EXP") ||
    upper.includes("IMP") ||
    upper.includes("RUTE") ||
    upper.includes("CONTAINER") ||
    upper.includes("KARAWANG") ||
    upper.includes("PLB") ||
    upper.includes("DEPO") ||
    upper.includes("YARD") ||
    upper.includes("CIKARANG") ||
    upper.includes("JAKARTA") ||
    upper.includes("SURABAYA") ||
    upper.includes("PERAWANG") ||
    upper.includes("TANGERANG") ||
    upper.includes("SERANG") ||
    upper.includes("MOJOKERTO") ||
    upper.includes("SIDOARJO") ||
    upper.includes("MARUNDA") ||
    upper.includes("PRIOK") ||
    upper.includes("PERAK") ||
    upper.includes("CIKUPA") ||
    upper.includes("CIBITUNG") ||
    upper.includes("BEKASI")
  ) {
    return "";
  }
  return cleaned;
}

export function cleanDriver(val?: string): string {
  if (!val) return "";
  const cleaned = val.trim();
  const upper = cleaned.toUpperCase();
  if (
    !upper ||
    upper === "#N/A" ||
    upper === "N/A" ||
    upper === "-" ||
    upper === "NONE" ||
    upper === "NULL" ||
    upper === "UNMAPPED" ||
    upper === "NO DRIVER" ||
    upper === "EMPTY" ||
    upper === "UNDEFINED" ||
    upper.includes("FULL TRUCKING") ||
    upper.includes("TRUCKING") ||
    upper.includes("SERVICE") ||
    upper.includes("RUTE") ||
    upper.includes("EXP - IMP") ||
    upper.includes("EXP") ||
    upper.includes("IMP") ||
    upper.includes("KOJA") ||
    upper.includes("NPCT") ||
    upper.includes("IKK") ||
    upper.includes("PORT") ||
    upper.includes("CONTAINER")
  ) {
    return "";
  }
  return cleaned;
}

export function mapSpreadsheetRowToOrder(
  row: Record<string, string>,
  index: number,
  mapping?: ColumnMapping,
  formulaRules?: FormulaRule[]
): Order {
  const keys = Object.keys(row);

  const getVal = (exactOrMappedField?: string, colIndexFallback?: number[], ...possibleKeys: string[]) => {
    // 1. Check mapped field
    if (exactOrMappedField && exactOrMappedField.trim()) {
      const fieldTarget = exactOrMappedField.trim().toLowerCase();
      const directMatch = keys.find((k) => !k.startsWith("__col_") && k.toLowerCase().trim() === fieldTarget);
      if (directMatch && row[directMatch] !== undefined && row[directMatch].trim() !== "") {
        return row[directMatch].trim();
      }
      const partialMatch = keys.find((k) => !k.startsWith("__col_") && k.toLowerCase().includes(fieldTarget));
      if (partialMatch && row[partialMatch] !== undefined && row[partialMatch].trim() !== "") {
        return row[partialMatch].trim();
      }
    }

    // 2. Exact match on named headers
    for (const pk of possibleKeys) {
      const target = pk.toLowerCase().trim();
      const exactMatch = keys.find((k) => !k.startsWith("__col_") && k.toLowerCase().trim() === target);
      if (exactMatch && row[exactMatch] !== undefined && row[exactMatch].trim() !== "") {
        return row[exactMatch].trim();
      }
    }

    // 3. Partial match on named headers
    for (const pk of possibleKeys) {
      const target = pk.toLowerCase().trim();
      if (target.length < 3) continue;
      const subMatch = keys.find((k) => !k.startsWith("__col_") && k.toLowerCase().includes(target));
      if (subMatch && row[subMatch] !== undefined && row[subMatch].trim() !== "") {
        return row[subMatch].trim();
      }
    }

    // 4. Fallback to column index position
    if (colIndexFallback && colIndexFallback.length > 0) {
      for (const idx of colIndexFallback) {
        const rawColVal = row[`__col_${idx}`];
        if (rawColVal !== undefined && rawColVal.trim() !== "") {
          return rawColVal.trim();
        }
      }
    }

    return "";
  };

  const idExecute = getVal("id order execute", [1], "id_order_execute", "id execute");
  const idPooling = getVal("id pooling order", [2], "id_pooling_order", "id pooling");
  const id =
    idExecute ||
    idPooling ||
    getVal(
      mapping?.idField,
      [0],
      "id order",
      "order_id",
      "id"
    ) || `ORD-GS-${String(index + 1).padStart(3, "0")}`;
  const poolingId = idPooling || (id.includes(".") ? id.split(".")[0] : id);

  const rawNoJobOrder = getVal(
    "no job order",
    [5, 4, 6],
    "no job order",
    "no. job order",
    "no_job_order",
    "job order no",
    "job order number",
    "no. job",
    "no spk",
    "no order"
  );
  const isJobTypeStr =
    !rawNoJobOrder ||
    /trip basis|reguler|emkl|trucking|rtb|type|jenis/i.test(rawNoJobOrder);
  const noJobOrder = !isJobTypeStr ? rawNoJobOrder : (idPooling || idExecute || id);

  const rawType = getVal(
    mapping?.typeField,
    [16, 17, 15],
    "freight type",
    "freight_type",
    "order type",
    "tipe order",
    "tipe freight",
    "tipe",
    "type",
    "jenis"
  ).toLowerCase();

  let type: OrderType = "ekspor";
  if (rawType.includes("impor") || rawType.includes("import")) {
    type = "impor";
  } else if (rawType.includes("repo") || rawType.includes("relokasi")) {
    type = "repo";
  } else if (rawType.includes("ekspor") || rawType.includes("export")) {
    type = "ekspor";
  } else {
    type = "ekspor";
  }

  const customer =
    getVal(
      mapping?.customerField,
      [7, 6, 8],
      "customer",
      "pelanggan",
      "client",
      "pt",
      "nama pelanggan"
    ) || "PT Indah Kiat Pulp & Paper";

  const rawPickUp = getVal(
    "pick up location",
    [10, 13, 18, 19, 20],
    "pick up location",
    "pickup location",
    "pick up",
    "address loading point",
    "lokasi asal",
    "lokasi muat"
  );
  const rawDrop = getVal(
    "drop of location",
    [21, 22, 23],
    "drop of location",
    "drop location",
    "address unloading point",
    "lokasi tujuan"
  );
  const rawCsvOrigin = getVal("origin", [10, 13, 18, 19], "origin", "asal");
  const rawCsvDest = getVal("destination", [21, 23], "destination", "tujuan");

  let origin = "";
  if (rawPickUp && rawPickUp.trim()) {
    origin = rawPickUp.trim();
  } else if (rawCsvOrigin && rawCsvOrigin.trim() && rawCsvOrigin.trim().toUpperCase() !== "ORIGIN") {
    origin = rawCsvOrigin.trim();
  }

  if (!origin) origin = "IKK Karawang";

  let destination = "";
  if (rawCsvDest && rawCsvDest.trim() && rawCsvDest.trim().toUpperCase() !== "DESTINATION") {
    destination = rawCsvDest.trim();
  }

  if (!destination && rawDrop) {
    const dUpper = rawDrop.trim().toUpperCase();
    if (dUpper.includes("UTC")) destination = "UTC";
    else if (dUpper.includes("BSA")) destination = "BSA";
    else if (dUpper.includes("NPCT 1") || dUpper.includes("NPCT1")) destination = "NPCT 1";
    else if (dUpper.includes("KOJA")) destination = "KOJA";
    else if (dUpper.includes("PDT")) destination = "DEPO PDT";
    else destination = rawDrop.trim();
  }

  if (!destination) destination = "Tj. Priok Port";

  const unitType =
    getVal(
      mapping?.unitTypeField,
      [14, 15],
      "unit type",
      "tipe unit",
      "unit",
      "trailer",
      "armada"
    ) || "Trailer 4x2 40ft";

  const lastUpdateCS =
    getVal(
      mapping?.lastUpdateCSField,
      [58, 57, 59, 30, 29, 31, 28],
      "bg last update cs",
      "last update cs",
      "last_update_cs",
      "update cs",
      "cs update",
      "status cdo",
      "status_cdo",
      "last update"
    ) || "WAITING CONFIRM";

  const { status } = resolveCSStatus(lastUpdateCS);

  const eta =
    getVal(
      mapping?.etaField,
      [11, 50, 51, 7],
      "estimate req dlv date",
      "estimate req",
      "dlv date",
      "eta",
      "estimasi",
      "tanggal",
      "date",
      "jadwal"
    ) || "";
  const bookingDate =
    getVal("booking date", [], "tgl booking", "tgl order", "date") || "22 Jul 2026";

  const requestStuffing = getVal(
    "request stuffing / stripping / ondock",
    [17, 18, 19, 16],
    "request stuffing / stripping / ondock",
    "stuffing / stripping / ondock",
    "tuffing / stripping / ondock",
    "stuffing/stripping/ondock",
    "request stuffing",
    "stuffing",
    "stripping",
    "ondock"
  );

  const rawQty = getVal(
    mapping?.quantityField,
    [15, 14, 16],
    "quantity",
    "qty",
    "jumlah",
    "total quantity"
  );
  const parsedQty = parseInt(rawQty, 10);
  const quantity = !isNaN(parsedQty) && parsedQty > 0 ? parsedQty : 1;

  const rawDriver = getVal(
    mapping?.driverField,
    [30, 59, 51],
    "id - driver name",
    "driver name",
    "driver_name",
    "driver",
    "supir",
    "pengemudi"
  );
  const driver = cleanDriver(rawDriver);

  const rawVehiclePlate = getVal(
    mapping?.vehiclePlateField,
    [29, 28, 40, 60, 52],
    "nopol",
    "plat",
    "nopol dedicated",
    "mirror nopol",
    "vehicle",
    "unit id"
  );
  const vehiclePlate = cleanVehiclePlate(rawVehiclePlate);
  const statusRealtime = getVal(
    mapping?.statusRealtimeField,
    [31, 55, 13, 10],
    "status realtime",
    "status_realtime",
    "realtime status",
    "lokasi muat",
    "origin"
  );

  let notes = getVal("notes", [32, 31], "catatan", "keterangan");

  const commercialRoute = getVal(
    "commercial route",
    [24, 25, 23],
    "commercial route",
    "commercial_route",
    "route commercial",
    "rute komersial"
  );

  const rawStatusPooling = getVal(
    "status pooling",
    [30, 31, 32],
    "status pooling",
    "status_pooling",
    "status pooling order",
    "status_pooling_order",
    "status pool",
    "pooling status"
  );

  let statusPooling = "NEED ACTION";
  if (rawStatusPooling && rawStatusPooling.trim()) {
    const upper = rawStatusPooling.trim().toUpperCase();
    if (upper.includes("CANCEL") || upper.includes("BATAL") || upper.includes("MISSED")) {
      statusPooling = "CANCEL";
    } else if (
      upper.includes("NEED") ||
      upper.includes("ACTION") ||
      upper.includes("DRAFT") ||
      upper.includes("PENDING") ||
      upper.includes("WAIT")
    ) {
      statusPooling = "NEED ACTION";
    } else if (upper.includes("CONFIRM") || upper.includes("DONE") || upper.includes("OK")) {
      statusPooling = "CONFIRM";
    } else {
      statusPooling = "NEED ACTION";
    }
  } else {
    statusPooling = "NEED ACTION";
  }

  const { freightType, freightType2 } = deriveFreightTypes(
    commercialRoute,
    rawPickUp || origin,
    rawDrop || destination,
    notes
  );

  if (freightType2 === "REPO EMPTY") {
    type = "repo_empty";
  } else if (freightType2 === "REPO FULL") {
    type = "repo_full";
  } else if (freightType2 === "IMPORT") {
    type = "impor";
  } else {
    type = "ekspor";
  }

  return {
    id,
    poolingId,
    noJobOrder,
    commercialRoute,
    statusPooling,
    type,
    freightType,
    freightType2,
    customer,
    origin: origin || "IKK Karawang",
    destination,
    unitType,
    status,
    eta,
    bookingDate,
    quantity,
    driver,
    vehiclePlate,
    statusRealtime: statusRealtime || "",
    requestStuffing: requestStuffing || "",
    notes,
    lastUpdateCS,
    source: "Google Sheet"
  };
}

export function parseSpreadsheetInfo(inputUrlOrId: string, defaultGid = GID_POOLING): { spreadsheetId: string; gid: string } {
  let spreadsheetId = SPREADSHEET_ID;
  let gid = defaultGid;

  if (!inputUrlOrId) return { spreadsheetId, gid };

  const docMatch = inputUrlOrId.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  if (docMatch && docMatch[1]) {
    spreadsheetId = docMatch[1];
  } else if (!inputUrlOrId.includes("/") && inputUrlOrId.length > 20) {
    spreadsheetId = inputUrlOrId.trim();
  }

  const gidParamMatch = inputUrlOrId.match(/[?&]gid=([0-9]+)/) || inputUrlOrId.match(/#gid=([0-9]+)/);
  if (gidParamMatch && gidParamMatch[1]) {
    gid = gidParamMatch[1];
  }

  return { spreadsheetId, gid };
}

const SHEET_ENGINE_CACHE_TTL_MS = 600_000;
const SHEET_ENGINE_CACHE_MAX = 15;
const sheetEngineCache = new Map<string, { timestamp: number; data: any }>();
const sheetEngineInFlight = new Map<string, Promise<any>>();

function getWallClockSlotStartMs(now = Date.now()): number {
  const d = new Date(now);
  const slotMinute = Math.floor((d.getUTCMinutes() - 5) / 10) * 10 + 5;
  return Date.UTC(
    d.getUTCFullYear(),
    d.getUTCMonth(),
    d.getUTCDate(),
    d.getUTCHours(),
    slotMinute,
    0,
    0
  );
}

let executedMapCache: { timestamp: number; map: Map<string, any> } | null = null;
let executedMapInFlight: Promise<Map<string, any>> | null = null;

function buildRawRecordGetter(headers: string[]) {
  const lowerHeaders = headers.map((h) => h.toLowerCase().trim());

  const resolveCandidateIndices = (
    exactOrMappedField?: string,
    colIndexFallback?: number[],
    ...possibleKeys: string[]
  ): number[] => {
    const indices: number[] = [];
    const pushIfNew = (idx: number) => {
      if (idx >= 0 && !indices.includes(idx)) indices.push(idx);
    };

    if (exactOrMappedField && exactOrMappedField.trim()) {
      const target = exactOrMappedField.trim().toLowerCase();
      pushIfNew(lowerHeaders.findIndex((h) => h === target));
      pushIfNew(lowerHeaders.findIndex((h) => h.includes(target)));
    }

    for (const pk of possibleKeys) {
      const target = pk.toLowerCase().trim();
      pushIfNew(lowerHeaders.findIndex((h) => h === target));
    }

    for (const pk of possibleKeys) {
      const target = pk.toLowerCase().trim();
      if (target.length < 3) continue;
      pushIfNew(lowerHeaders.findIndex((h) => h.includes(target)));
    }

    if (colIndexFallback && colIndexFallback.length > 0) {
      for (const idx of colIndexFallback) {
        pushIfNew(idx);
      }
    }

    return indices;
  };

  const specs = {
    idExecute: resolveCandidateIndices("id order execute", [1], "id_order_execute", "id execute"),
    idPooling: resolveCandidateIndices("id pooling order", [2], "id_pooling_order", "id pooling"),
    noJobOrder: resolveCandidateIndices(
      "no job order",
      [5, 4, 6],
      "no job order",
      "no. job order",
      "no_job_order",
      "job order no",
      "job order number",
      "no. job",
      "no spk",
      "no order"
    ),
    rawPickUp: resolveCandidateIndices(
      "pick up location",
      [10, 13, 18, 19, 20],
      "pick up location",
      "pickup location",
      "pick up",
      "address loading point",
      "lokasi asal",
      "lokasi muat"
    ),
    rawDrop: resolveCandidateIndices(
      "drop of location",
      [21, 22, 23],
      "drop of location",
      "drop location",
      "address unloading point",
      "lokasi tujuan"
    ),
    rawCsvOrigin: resolveCandidateIndices("origin", [10, 13, 18, 19], "origin", "asal"),
    rawCsvDest: resolveCandidateIndices("destination", [21, 23], "destination", "tujuan"),
    bookingDate: resolveCandidateIndices("booking date", [], "tgl booking", "tgl order", "date"),
    requestStuffing: resolveCandidateIndices(
      "request stuffing / stripping / ondock",
      [17, 18, 19, 16],
      "request stuffing / stripping / ondock",
      "stuffing / stripping / ondock",
      "tuffing / stripping / ondock",
      "stuffing/stripping/ondock",
      "request stuffing",
      "stuffing",
      "stripping",
      "ondock"
    ),
    notes: resolveCandidateIndices("notes", [32, 31], "catatan", "keterangan"),
    commercialRoute: resolveCandidateIndices(
      "commercial route",
      [24, 25, 23],
      "commercial route",
      "commercial_route",
      "route commercial",
      "rute komersial"
    ),
    rawStatusPooling: resolveCandidateIndices(
      "status pooling",
      [30, 31, 32],
      "status pooling",
      "status_pooling",
      "status pooling order",
      "status_pooling_order",
      "status pool",
      "pooling status"
    )
  };

  return (mapping?: ColumnMapping) => {
    const idFallback = resolveCandidateIndices(mapping?.idField, [0], "id order", "order_id", "id");
    const typeIndices = resolveCandidateIndices(
      mapping?.typeField,
      [16, 17, 15],
      "freight type",
      "freight_type",
      "order type",
      "tipe order",
      "tipe freight",
      "tipe",
      "type",
      "jenis"
    );
    const customerIndices = resolveCandidateIndices(
      mapping?.customerField,
      [7, 6, 8],
      "customer",
      "pelanggan",
      "client",
      "pt",
      "nama pelanggan"
    );
    const unitTypeIndices = resolveCandidateIndices(
      mapping?.unitTypeField,
      [14, 15],
      "unit type",
      "tipe unit",
      "unit",
      "trailer",
      "armada"
    );
    const lastUpdateCSIndices = resolveCandidateIndices(
      mapping?.lastUpdateCSField,
      [58, 57, 59, 30, 29, 31, 28],
      "bg last update cs",
      "last update cs",
      "last_update_cs",
      "update cs",
      "cs update",
      "status cdo",
      "status_cdo",
      "last update"
    );
    const etaIndices = resolveCandidateIndices(
      mapping?.etaField,
      [11, 50, 51, 7],
      "estimate req dlv date",
      "estimate req",
      "dlv date",
      "eta",
      "estimasi",
      "tanggal",
      "date",
      "jadwal"
    );
    const qtyIndices = resolveCandidateIndices(
      mapping?.quantityField,
      [15, 14, 16],
      "quantity",
      "qty",
      "jumlah",
      "total quantity"
    );
    const driverIndices = resolveCandidateIndices(
      mapping?.driverField,
      [30, 59, 51],
      "id - driver name",
      "driver name",
      "driver_name",
      "driver",
      "supir",
      "pengemudi"
    );
    const vehiclePlateIndices = resolveCandidateIndices(
      mapping?.vehiclePlateField,
      [29, 28, 40, 60, 52],
      "nopol",
      "plat",
      "nopol dedicated",
      "mirror nopol",
      "vehicle",
      "unit id"
    );
    const statusRealtimeIndices = resolveCandidateIndices(
      mapping?.statusRealtimeField,
      [31, 55, 13, 10],
      "status realtime",
      "status_realtime",
      "realtime status",
      "lokasi muat",
      "origin"
    );

    const pick = (rowValues: string[], candidateIndices: number[]): string => {
      for (let i = 0; i < candidateIndices.length; i++) {
        const val = rowValues[candidateIndices[i]];
        if (val !== undefined && val !== "") {
          const trimmed = val.trim();
          if (trimmed !== "") return trimmed;
        }
      }
      return "";
    };

    return (rowValues: string[], index: number, sourceName: string, sourceUrl: string): Order => {
      const idExecute = pick(rowValues, specs.idExecute);
      const idPooling = pick(rowValues, specs.idPooling);
      const id =
        idExecute ||
        idPooling ||
        pick(rowValues, idFallback) ||
        `ORD-GS-${String(index + 1).padStart(3, "0")}`;
      const poolingId = idPooling || (id.includes(".") ? id.split(".")[0] : id);

      const rawNoJobOrder = pick(rowValues, specs.noJobOrder);
      const isJobTypeStr =
        !rawNoJobOrder ||
        /trip basis|reguler|emkl|trucking|rtb|type|jenis/i.test(rawNoJobOrder);
      const noJobOrder = !isJobTypeStr ? rawNoJobOrder : idPooling || idExecute || id;

      const rawType = pick(rowValues, typeIndices).toLowerCase();
      let type: OrderType = "ekspor";
      if (rawType.includes("impor") || rawType.includes("import")) type = "impor";
      else if (rawType.includes("repo") || rawType.includes("relokasi")) type = "repo";

      const customer = pick(rowValues, customerIndices) || "PT Indah Kiat Pulp & Paper";
      const rawPickUp = pick(rowValues, specs.rawPickUp);
      const rawDrop = pick(rowValues, specs.rawDrop);
      const rawCsvOrigin = pick(rowValues, specs.rawCsvOrigin);
      const rawCsvDest = pick(rowValues, specs.rawCsvDest);

      let origin = "";
      if (rawPickUp) {
        origin = rawPickUp;
      } else if (rawCsvOrigin && rawCsvOrigin.toUpperCase() !== "ORIGIN") {
        origin = rawCsvOrigin;
      }
      if (!origin) origin = "IKK Karawang";

      let destination = "";
      if (rawCsvDest && rawCsvDest.toUpperCase() !== "DESTINATION") {
        destination = rawCsvDest;
      }
      if (!destination && rawDrop) {
        const dUpper = rawDrop.toUpperCase();
        if (dUpper.includes("UTC")) destination = "UTC";
        else if (dUpper.includes("BSA")) destination = "BSA";
        else if (dUpper.includes("NPCT 1") || dUpper.includes("NPCT1")) destination = "NPCT 1";
        else if (dUpper.includes("KOJA")) destination = "KOJA";
        else if (dUpper.includes("PDT")) destination = "DEPO PDT";
        else destination = rawDrop;
      }
      if (!destination) destination = "Tj. Priok Port";

      const unitType = pick(rowValues, unitTypeIndices) || "Trailer 4x2 40ft";
      const lastUpdateCS = pick(rowValues, lastUpdateCSIndices) || "WAITING CONFIRM";
      const { status } = resolveCSStatus(lastUpdateCS);
      const eta = pick(rowValues, etaIndices);
      const bookingDate = pick(rowValues, specs.bookingDate) || "22 Jul 2026";
      const requestStuffing = pick(rowValues, specs.requestStuffing);
      const parsedQty = parseInt(pick(rowValues, qtyIndices), 10);
      const quantity = !isNaN(parsedQty) && parsedQty > 0 ? parsedQty : 1;
      const driver = cleanDriver(pick(rowValues, driverIndices));
      const vehiclePlate = cleanVehiclePlate(pick(rowValues, vehiclePlateIndices));
      const statusRealtime = pick(rowValues, statusRealtimeIndices);
      const notes = pick(rowValues, specs.notes);
      const commercialRoute = pick(rowValues, specs.commercialRoute);
      const rawStatusPooling = pick(rowValues, specs.rawStatusPooling);

      let statusPooling = "NEED ACTION";
      if (rawStatusPooling) {
        const upper = rawStatusPooling.toUpperCase();
        if (upper.includes("CANCEL") || upper.includes("BATAL") || upper.includes("MISSED")) {
          statusPooling = "CANCEL";
        } else if (
          upper.includes("NEED") ||
          upper.includes("ACTION") ||
          upper.includes("DRAFT") ||
          upper.includes("PENDING") ||
          upper.includes("WAIT")
        ) {
          statusPooling = "NEED ACTION";
        } else if (upper.includes("CONFIRM") || upper.includes("DONE") || upper.includes("OK")) {
          statusPooling = "CONFIRM";
        }
      }

      const { freightType, freightType2 } = deriveFreightTypes(
        commercialRoute,
        rawPickUp || origin,
        rawDrop || destination,
        notes
      );

      if (freightType2 === "REPO EMPTY") type = "repo_empty";
      else if (freightType2 === "REPO FULL") type = "repo_full";
      else if (freightType2 === "IMPORT") type = "impor";
      else type = "ekspor";

      return {
        id,
        poolingId,
        noJobOrder,
        commercialRoute,
        statusPooling,
        type,
        freightType,
        freightType2,
        customer,
        origin: origin || "IKK Karawang",
        destination,
        unitType,
        status,
        eta,
        bookingDate,
        quantity,
        driver,
        vehiclePlate,
        statusRealtime: statusRealtime || "",
        requestStuffing: requestStuffing || "",
        notes,
        lastUpdateCS,
        source: "Google Sheet",
        sourceSheetName: sourceName,
        sourceUrl
      };
    };
  };
}

export async function fetchSheetData(source: {
  url: string;
  name: string;
  id?: string;
  gid?: string;
  headerRowIndex?: number;
  columnMapping?: ColumnMapping;
  formulaRules?: FormulaRule[];
  forceRefresh?: boolean;
}) {
  const { spreadsheetId, gid } = parseSpreadsheetInfo(
    source.url || source.id || "",
    source.gid || GID_EXECUTED
  );
  const forceRefresh = Boolean(source.forceRefresh);
  const cacheKey = JSON.stringify({
    spreadsheetId,
    gid,
    headerRowIndex: source.headerRowIndex ?? source.columnMapping?.headerRowIndex ?? null,
    columnMapping: source.columnMapping || null,
    formulaRules: source.formulaRules || null
  });

  if (!forceRefresh) {
    const now = Date.now();
    const slotStartMs = getWallClockSlotStartMs(now);
    const cached = sheetEngineCache.get(cacheKey);
    if (
      cached &&
      cached.timestamp >= slotStartMs &&
      now - cached.timestamp < SHEET_ENGINE_CACHE_TTL_MS
    ) {
      return cached.data;
    }
    const existing = sheetEngineInFlight.get(cacheKey);
    if (existing) return existing;
  }

  const runFetch = async () => {
    const csvUrls = [
      `https://docs.google.com/spreadsheets/d/${spreadsheetId}/export?format=csv&gid=${gid}`,
      `https://docs.google.com/spreadsheets/d/${spreadsheetId}/gviz/tq?tqx=out:csv&gid=${gid}`,
      `https://docs.google.com/spreadsheets/d/${spreadsheetId}/export?format=csv`
    ];

    let csvContent = "";
    let lastErr = null;

    for (const csvUrl of csvUrls) {
      try {
        const response = await fetch(csvUrl, {
          headers: {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"
          }
        });
        if (response.ok) {
          const text = await response.text();
          if (text && text.length > 10 && !text.includes("<!DOCTYPE html")) {
            csvContent = text;
            break;
          }
        }
      } catch (err) {
        lastErr = err;
      }
    }

    if (!csvContent) {
      throw new Error(
        `Gagal mengunduh CSV dari sheet "${
          source.name || "Spreadsheet"
        }". Pastikan spreadsheet bersifat Publik ("Siapa saja yang memiliki link").`
      );
    }

    const customHeaderRowIndex = source.headerRowIndex ?? source.columnMapping?.headerRowIndex;
    const records = parseCSVRecords(csvContent);
    const sourceName = source.name || "Google Sheet";
    const resolvedSourceUrl =
      source.url ||
      `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit#gid=${gid}`;

    let headers: string[] = [];
    const orders: Order[] = [];

    if (records.length > 0) {
      let dataStartIndex = 1;
      if (typeof customHeaderRowIndex === "number" && customHeaderRowIndex >= 0) {
        dataStartIndex = customHeaderRowIndex + 1;
      } else {
        for (let i = 0; i < Math.min(records.length, 10); i++) {
          const row = records[i];
          if (
            row &&
            row.some(
              (cell) =>
                /^sm-d\d+/i.test(cell) ||
                /^ord-\d+/i.test(cell) ||
                (cell.length > 3 && /^\d+$/.test(row[0]) && i > 0)
            )
          ) {
            dataStartIndex = i;
            break;
          }
        }
      }

      const maxCols = Math.max(...records.slice(0, dataStartIndex).map((r) => r.length));
      for (let col = 0; col < maxCols; col++) {
        const parts: string[] = [];
        for (let r = 0; r < dataStartIndex; r++) {
          const val = records[r]?.[col];
          if (val && !parts.some((p) => p.toLowerCase() === val.toLowerCase())) {
            parts.push(val.replace(/[\r\n]+/g, " ").trim());
          }
        }
        headers.push(parts.join(" ").trim() || `Kolom ${col + 1}`);
      }

      const mapRowFast = buildRawRecordGetter(headers)(source.columnMapping);
      let rowIdx = 0;
      for (let i = dataStartIndex; i < records.length; i++) {
        const values = records[i];
        if (!values || values.length === 0) continue;
        let hasVal = false;
        for (let c = 0; c < values.length; c++) {
          if (values[c]) {
            hasVal = true;
            break;
          }
        }
        if (!hasVal) continue;
        orders.push(mapRowFast(values, rowIdx++, sourceName, resolvedSourceUrl));
      }
    }

    const result = {
      sheetId: source.id || spreadsheetId,
      sheetName: sourceName,
      spreadsheetId,
      gid,
      headers,
      rowCount: orders.length,
      orders
    };

    if (orders.length > 0) {
      if (sheetEngineCache.size >= SHEET_ENGINE_CACHE_MAX) {
        const firstKey = sheetEngineCache.keys().next().value;
        if (firstKey) sheetEngineCache.delete(firstKey);
      }
      sheetEngineCache.set(cacheKey, { timestamp: Date.now(), data: result });
    }
    return result;
  };

  if (forceRefresh) return runFetch();
  const promise = runFetch().finally(() => {
    sheetEngineInFlight.delete(cacheKey);
  });
  sheetEngineInFlight.set(cacheKey, promise);
  return promise;
}

export async function getExecutedLookupMap(forceRefresh = false): Promise<Map<string, any>> {
  const now = Date.now();
  const slotStartMs = getWallClockSlotStartMs(now);
  if (
    !forceRefresh &&
    executedMapCache &&
    executedMapCache.timestamp >= slotStartMs &&
    now - executedMapCache.timestamp < SHEET_ENGINE_CACHE_TTL_MS
  ) {
    return executedMapCache.map;
  }
  if (!forceRefresh && executedMapInFlight) {
    return executedMapInFlight;
  }

  const runMap = async () => {
    const map = new Map<string, any>();
    try {
      const executedSheet = await fetchSheetData({
        name: "EXECUTED SINARMAS",
        url: `https://docs.google.com/spreadsheets/d/${SPREADSHEET_ID}/edit?gid=${GID_EXECUTED}`,
        forceRefresh
      });

      for (const ord of executedSheet.orders) {
        const keysToStore = new Set<string>();

        if (ord.id) {
          const k1 = ord.id.replace(/[^a-zA-Z0-9]/g, "").toLowerCase();
          if (k1) keysToStore.add(k1);

          if (ord.id.includes(".")) {
            const base = ord.id.split(".")[0];
            if (base) {
              const kBase = base.replace(/[^a-zA-Z0-9]/g, "").toLowerCase();
              if (kBase) keysToStore.add(kBase);
            }
          }
        }

        if (ord.poolingId) {
          const k2 = ord.poolingId.replace(/[^a-zA-Z0-9]/g, "").toLowerCase();
          if (k2) keysToStore.add(k2);
        }

        for (const key of keysToStore) {
          const existing = map.get(key);
          if (!existing) {
            map.set(key, ord);
          } else {
            const curCS = (ord.lastUpdateCS || "").trim();
            const exCS = (existing.lastUpdateCS || "").trim();

            let preferredCS = existing.lastUpdateCS;
            if ((!exCS || exCS === "WAITING CONFIRM") && curCS && curCS !== "WAITING CONFIRM") {
              preferredCS = curCS;
            } else if (curCS && curCS !== "WAITING CONFIRM") {
              const { status: curStatus } = resolveCSStatus(curCS);
              if (curStatus === "in_progress" || curStatus === "done") {
                preferredCS = curCS;
              }
            }

            map.set(key, {
              ...existing,
              lastUpdateCS: preferredCS,
              driver: ord.driver || existing.driver,
              vehiclePlate: ord.vehiclePlate || existing.vehiclePlate,
              statusRealtime: ord.statusRealtime || existing.statusRealtime,
              notes: ord.notes || existing.notes
            });
          }
        }
      }
      if (map.size > 0) {
        executedMapCache = { timestamp: Date.now(), map };
      }
    } catch (err) {
      console.warn("Executed Sinarmas lookup fetch warning:", err);
      if (executedMapCache) return executedMapCache.map;
    }
    return map;
  };

  if (forceRefresh) return runMap();
  executedMapInFlight = runMap().finally(() => {
    executedMapInFlight = null;
  });
  return executedMapInFlight;
}

export function enrichAndDeduplicateOrders(rawOrders: Order[], executedMap: Map<string, any>): Order[] {
  const cleanOrders = rawOrders.filter((ord) => {
    const customer = (ord.customer || "").toUpperCase();
    const notes = (ord.notes || "").toUpperCase();
    const id = (ord.id || "").toUpperCase();
    if (customer.includes("JANGAN DI HAPUS") || notes.includes("JANGAN DI HAPUS") || id.includes("JANGAN DI HAPUS")) {
      return false;
    }
    return true;
  });

  const poolingOrders = cleanOrders.filter((ord) => {
    const sheetName = (ord.sourceSheetName || "").toUpperCase();
    return !sheetName.includes("EXECUTE");
  });

  if (poolingOrders.length > 0) {
    const mergedMap = new Map<string, Order>();

    for (const ord of poolingOrders) {
      const normKey = (ord.id || "").replace(/[^a-zA-Z0-9]/g, "").toLowerCase();
      if (!normKey) continue;

      const execInfo = executedMap.get(normKey);
      const updated = { ...ord };

      if (execInfo) {
        const execCS = (execInfo.lastUpdateCS || "").trim();
        if (execCS && execCS !== "WAITING CONFIRM") {
          updated.lastUpdateCS = execCS;
        } else if (execCS && updated.lastUpdateCS === "WAITING CONFIRM") {
          updated.lastUpdateCS = execCS;
        }
        if (execInfo.driver) updated.driver = execInfo.driver;
        if (execInfo.vehiclePlate) updated.vehiclePlate = execInfo.vehiclePlate;
        if (execInfo.statusRealtime) updated.statusRealtime = execInfo.statusRealtime;
      }

      updated.status = resolveCSStatus(updated.lastUpdateCS).status;
      mergedMap.set(normKey, updated);
    }

    return Array.from(mergedMap.values());
  }

  return cleanOrders.map((ord) => ({
    ...ord,
    status: resolveCSStatus(ord.lastUpdateCS).status
  }));
}
