import { randomBytes, randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { EventStatus, Prisma } from "@/generated/prisma/client";
import { eventCategories, slugifyCategory } from "@/lib/event-categories";
import { eventTypes, occurrenceSchema, onlineUrlSchema, validateSchedule } from "@/lib/event-input";
import { prepareSchedule } from "@/lib/event-schedule";
import { validateMcpAccessToken } from "@/lib/mcp-auth";
import { fetchPosterFromUrl } from "@/lib/mcp-poster-url";
import { patchEvent, updateSchema } from "@/lib/patch-event";
import { prisma } from "@/lib/prisma";
import { deleteImage, detectImageType, putImage } from "@/lib/s3";
import { slugify } from "@/lib/utils";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const noAuth = [{ type: "noauth" }];
const oauth = [{ type: "oauth2", scopes: ["events:write"] }];
const readAnnotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const maxCoverBytes = 8 * 1024 * 1024;
const supportedImageTypes = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);

const chatGptFileSchema = z.object({
  download_url: z.string().url().max(4096).describe("URL temporaneo del file fornito da ChatGPT"),
  file_id: z.string().trim().min(1).max(256).describe("ID del file fornito da ChatGPT"),
  mime_type: z.string().max(100).optional().describe("Tipo MIME dichiarato dal file"),
  file_name: z.string().max(255).optional().describe("Nome originale del file"),
}).strict();

async function fetchCoverImage(file: z.infer<typeof chatGptFileSchema>) {
  let url: URL;
  try {
    url = new URL(file.download_url);
  } catch {
    throw new Error("URL copertina non valido.");
  }
  if (url.protocol !== "https:" || url.hostname !== "files.oaiusercontent.com" || (url.port && url.port !== "443") || url.username || url.password || url.hash) {
    throw new Error("La copertina deve essere un file allegato direttamente in ChatGPT.");
  }

  const declaredMimeType = file.mime_type?.split(";")[0].trim().toLowerCase();
  if (declaredMimeType && !supportedImageTypes.has(declaredMimeType)) {
    throw new Error("La copertina deve essere JPEG, PNG, WebP o GIF.");
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await fetch(url, { signal: controller.signal, redirect: "manual" });
    if (!response.ok || response.status >= 300) throw new Error("Download copertina non riuscito.");
    const contentLength = Number(response.headers.get("content-length") || 0);
    if (contentLength > maxCoverBytes) throw new Error("La copertina supera il limite di 8 MB.");
    if (!response.body) throw new Error("Il file della copertina è vuoto.");

    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxCoverBytes) {
        await reader.cancel();
        throw new Error("La copertina supera il limite di 8 MB.");
      }
      chunks.push(Buffer.from(value));
    }
    if (!totalBytes) throw new Error("Il file della copertina è vuoto.");

    const bytes = Buffer.concat(chunks, totalBytes);
    const imageType = detectImageType(bytes);
    if (!imageType) throw new Error("La copertina deve essere JPEG, PNG, WebP o GIF.");
    if (declaredMimeType && declaredMimeType !== imageType.type) throw new Error("Il formato della copertina non corrisponde al tipo dichiarato.");
    return { bytes, imageType };
  } finally {
    clearTimeout(timeout);
  }
}

function textResult(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }] };
}

function errorResult(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

async function getMcpAdmin(request: Request) {
  const account = await validateMcpAccessToken(request);
  if (!account) return null;
  const user = await prisma.user.findUnique({ where: { id: account.id }, select: { id: true, role: true, isActive: true } });
  return user?.isActive && user.role === "ADMIN" ? user : null;
}

function normalizedTitle(value: string) {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().replace(/\s+/g, " ");
}

function sameEventTitle(first: string, second: string) {
  const ignored = new Set(["a", "ad", "al", "alla", "alle", "allo", "ai", "agli", "all", "con", "da", "dal", "dalla", "dalle", "dei", "del", "della", "delle", "di", "e", "il", "in", "la", "le", "lo", "nel", "nella", "per", "su", "un", "una", "uno", "capodanno", "natale", "festa", "concerto", "evento", "2026", "2027"]);
  const left = new Set(normalizedTitle(first).split(" ").filter((word) => word.length > 1 && !ignored.has(word)));
  const right = new Set(normalizedTitle(second).split(" ").filter((word) => word.length > 1 && !ignored.has(word)));
  if (!left.size || !right.size) return false;
  if ([...left].every((word) => right.has(word)) && [...right].every((word) => left.has(word))) return true;
  if (Math.min(left.size, right.size) >= 2 && ([...left].every((word) => right.has(word)) || [...right].every((word) => left.has(word)))) return true;
  const overlap = [...left].filter((word) => right.has(word)).length;
  return overlap >= 2 && overlap / new Set([...left, ...right]).size >= 0.6;
}

function romeDate(value: Date) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "Europe/Rome", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(value);
  const part = (type: string) => parts.find((item) => item.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function createServer(request: Request) {
  const server = new McpServer({ name: "sardiniafestival", version: "1.2.0" }, {
    instructions: "Aiuta a proporre eventi in Sardegna. Prima di ogni proposta usa search_existing_events per controllare anche gli eventi PENDING; non creare mai un doppione. Per modifiche verificate usa get_published_event e poi update_published_event. Se un evento esiste ma manca la copertina, usa update_existing_event_image sul suo ID invece di reinserirlo. È valida la locandina autentica oppure una foto ufficiale specifica dell'evento pubblicata dal Comune o dall'organizzatore; ogni immagine fornita via URL viene copiata su S3. Per i Capodanni verificati usa set_event_featured. Non inventare dati mancanti; chiariscili con l'utente. Rispetta l'autorizzazione già data nella conversazione e chiedi conferma solo se non è chiara o se mancano dati necessari. submit_event determina lo stato dal ruolo attivo letto dal database al momento del salvataggio: gli amministratori attivi pubblicano direttamente, gli altri account inviano in revisione. Non chiedere mai password o token in chat. Interpreta gli orari locali in Europe/Rome, rispettando l'ora legale, e invia date ISO 8601 UTC con suffisso Z.",
    maxToolInputElements: 1500,
  });

  server.registerTool("list_event_categories", {
    title: "Categorie eventi",
    description: "Elenca le categorie disponibili per proporre un evento su SardiniaFestival. Usa il valore name restituito nel campo category della proposta.",
    inputSchema: {}, annotations: readAnnotations, _meta: { securitySchemes: noAuth },
  }, async () => textResult({ categories: eventCategories.map(({ name, label }) => ({ name, label, slug: slugifyCategory(name) })) }));

  server.registerTool("search_municipalities", {
    title: "Cerca comune",
    description: "Cerca un comune della Sardegna nell'anagrafica ufficiale del portale. Per un evento fisico usa l'id restituito come comuneId; per un evento itinerante cercalo per ogni sede. Chiedi chiarimenti se ci sono più corrispondenze.",
    inputSchema: { query: z.string().trim().min(2).max(80).describe("Nome, anche parziale, del comune sardo") },
    annotations: readAnnotations, _meta: { securitySchemes: noAuth },
  }, async ({ query }) => {
    const comuni = await prisma.comune.findMany({
      where: { name: { contains: query, mode: "insensitive" } },
      select: { id: true, name: true, provinceName: true, provinceCode: true },
      orderBy: { name: "asc" }, take: 20,
    });
    return textResult({ comuni });
  });

  server.registerTool("search_existing_events", {
    title: "Controlla eventi già presenti",
    description: "Cerca nel catalogo SardiniaFestival, inclusi gli eventi PENDING, per verificare se una proposta esiste già. Usa questa ricerca prima di submit_event e controlla comune, data, sede e titolo per evitare doppioni. Richiede un account amministratore collegato.",
    inputSchema: {
      query: z.string().trim().min(2).max(120).describe("Titolo, artista o parole distintive dell'evento"),
      comuneId: z.string().trim().max(80).optional().describe("Id del comune, se già noto"),
      city: z.string().trim().max(80).optional().describe("Comune o città, se comuneId non è disponibile"),
      from: z.string().datetime().optional().describe("Inizio intervallo date ISO 8601"),
      to: z.string().datetime().optional().describe("Fine intervallo date ISO 8601"),
    },
    annotations: readAnnotations, _meta: { securitySchemes: oauth },
  }, async ({ query, comuneId, city, from, to }) => {
    const admin = await getMcpAdmin(request);
    if (!admin) return errorResult("La ricerca del catalogo richiede il collegamento MCP di un account amministratore.");
    const events = await prisma.event.findMany({
      where: {
        status: { in: [EventStatus.PENDING, EventStatus.PUBLISHED] },
        ...(comuneId ? { comuneId } : {}),
        ...(from || to ? { startsAt: { ...(from ? { gte: new Date(from) } : {}), ...(to ? { lte: new Date(to) } : {}) } } : {}),
        OR: [
          { title: { contains: query, mode: "insensitive" } },
          { location: { contains: query, mode: "insensitive" } },
          { venue: { contains: query, mode: "insensitive" } },
          { dates: { some: { city: { contains: query, mode: "insensitive" } } } },
        ],
        ...(city && !comuneId ? { AND: [{ OR: [
          { location: { contains: city, mode: "insensitive" } },
          { dates: { some: { city: { contains: city, mode: "insensitive" } } } },
        ] }] } : {}),
      },
      orderBy: { startsAt: "asc" }, take: 50,
      select: {
        id: true, title: true, status: true, eventType: true, startsAt: true, endsAt: true, comuneId: true, location: true, venue: true,
        image: true, featured: true,
        images: { where: { isCover: true }, select: { id: true } },
        dates: { orderBy: { startsAt: "asc" }, select: { startsAt: true, endsAt: true, comuneId: true, city: true, venue: true, address: true, label: true, labelEn: true, latitude: true, longitude: true } },
      },
    });
    return textResult({ events: events.map(({ images, ...event }) => ({
      ...event,
      hasPoster: images.length > 0 || Boolean(event.image?.startsWith("/api/images/")),
      hasExternalImage: Boolean(event.image && !event.image.startsWith("/api/images/")),
    })) });
  });

  const eventKey = z.string().trim().min(1).max(100);
  server.registerTool("get_published_event", {
    title: "Leggi scheda pubblicata",
    description: "Solo ADMIN. Leggi i dati completi e la versione prima di correggere un evento.",
    inputSchema: { eventId: eventKey },
    annotations: readAnnotations, _meta: { securitySchemes: oauth },
  }, async ({ eventId }) => {
    if (!await getMcpAdmin(request)) return errorResult("Accesso amministratore richiesto.");
    const event = await prisma.event.findFirst({
      where: { id: eventId, status: "PUBLISHED" },
      select: {
        id: true, updatedAt: true, title: true, titleEn: true, description: true, descriptionTranslations: true,
        category: true, subcategory: true, subcategoryEn: true, website: true, contactEmail: true,
        price: true, priceEn: true, eventType: true, onlineUrl: true, startsAt: true, endsAt: true,
        comuneId: true, location: true, venue: true, address: true, latitude: true, longitude: true,
        dates: { orderBy: { startsAt: "asc" }, select: {
          startsAt: true, endsAt: true, label: true, labelEn: true, comuneId: true, city: true,
          venue: true, address: true, latitude: true, longitude: true, province: true,
        } },
      },
    });
    return event ? textResult(event) : errorResult("Evento pubblicato non trovato.");
  });

  const changesSchema = updateSchema.omit({
    featured: true, startsAt: true, endsAt: true, location: true, province: true,
  }).extend({
    status: z.literal("CANCELLED").optional(),
    website: z.string().url().regex(/^https?:\/\//i).optional(),
  });
  server.registerTool("update_published_event", {
    title: "Correggi evento pubblicato",
    description: "Solo ADMIN. Usa ID e updatedAt di get_published_event. Invia solo campi cambiati e verificati. dates sostituisce TUTTO il calendario, conserva le altre tappe. Orari UTC Z. CANCELLED solo per annullamento ufficiale.",
    inputSchema: { eventId: eventKey, expectedUpdatedAt: z.string().datetime(), changes: changesSchema },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false }, _meta: { securitySchemes: oauth },
  }, async ({ eventId, expectedUpdatedAt, changes }) => {
    const admin = await getMcpAdmin(request);
    if (!admin) return errorResult("Accesso amministratore richiesto.");
    if (!Object.keys(changes).length) return errorResult("Nessuna modifica indicata.");
    if (changes.dates) {
      const keys = changes.dates.map(d => JSON.stringify([Date.parse(d.startsAt), d.comuneId, d.venue?.toLowerCase()]));
      if (new Set(keys).size !== keys.length) return errorResult("Appuntamento duplicato.");
    }
    try {
      return await prisma.$transaction(async tx => {
        const active = await tx.user.findFirst({ where: { id: admin.id, role: "ADMIN", isActive: true }, select: { id: true } });
        if (!active) return errorResult("Accesso amministratore richiesto.");
        const response = await patchEvent(request, eventId, changes, tx, new Date(expectedUpdatedAt));
        const result = await response.json();
        if (!response.ok) return errorResult(result.error);
        const { id, title, status, updatedAt } = result.event;
        return textResult({ id, title, status, updatedAt, changedFields: Object.keys(changes) });
      });
    } catch {
      return errorResult("Aggiornamento non confermato. Rileggi la scheda prima di riprovare.");
    }
  });

  const existingEventImageSchema = {
    eventId: z.string().trim().min(1).max(100).describe("ID esatto ottenuto da search_existing_events"),
    coverImageUrl: z.string().trim().url().max(4096).refine((value) => value.startsWith("https://"), "L'immagine deve avere un URL HTTPS").describe("URL HTTPS diretto a una locandina autentica o a una foto ufficiale specifica dell'evento"),
  };
  const updateExistingEventImage = async ({ eventId, coverImageUrl }: { eventId: string; coverImageUrl: string }) => {
    const admin = await getMcpAdmin(request);
    if (!admin) return errorResult("L'aggiornamento delle locandine richiede il collegamento MCP di un account amministratore.");
    const existing = await prisma.event.findUnique({ where: { id: eventId }, select: { id: true, title: true, image: true, images: { where: { isCover: true }, select: { id: true } } } });
    if (!existing) return errorResult("Evento non trovato. Ricontrolla l'ID con search_existing_events.");
    if (existing.images.length) {
      const currentS3Cover = `/api/images/${existing.images[0].id}`;
      if (existing.image !== currentS3Cover) {
        await prisma.event.update({ where: { id: eventId }, data: { image: currentS3Cover } });
        return textResult({ eventId, coverImageSaved: true, message: "L'immagine già presente su S3 è stata collegata al record esistente." });
      }
      return errorResult(`L'evento «${existing.title}» ha già una copertina su S3. Non è stato modificato.`);
    }
    if (existing.image?.startsWith("/api/images/")) return errorResult(`L'evento «${existing.title}» ha già una copertina su S3. Non è stato modificato.`);
    let cover: Awaited<ReturnType<typeof fetchPosterFromUrl>>;
    try { cover = await fetchPosterFromUrl(coverImageUrl); }
    catch (error) {
      const message = error instanceof Error ? error.message : "Download copertina non riuscito.";
      return errorResult(`${message} L'evento non è stato modificato; verifica l'URL della locandina.`);
    }
    const key = `events/${eventId}/${randomUUID()}.${cover.imageType.extension}`;
    try {
      await putImage(key, cover.bytes, cover.imageType.type);
      const image = await prisma.$transaction(async (tx) => {
        const event = await tx.event.findUnique({ where: { id: eventId }, select: { id: true, title: true, image: true, _count: { select: { images: true } } } });
        if (!event) throw new Error("EVENT_NOT_FOUND");
        const existingCover = await tx.eventImage.findFirst({ where: { eventId, isCover: true }, select: { id: true } });
        if (event.image?.startsWith("/api/images/") || existingCover) throw new Error("COVER_ALREADY_EXISTS");
        if (event._count.images >= 20) throw new Error("EVENT_IMAGE_LIMIT");
        const created = await tx.eventImage.create({ data: {
          eventId, objectKey: key, contentType: cover.imageType.type,
          alt: `Immagine evento: ${event.title}`, isCover: true, sortOrder: 0,
        } });
        await tx.event.update({ where: { id: eventId }, data: { image: `/api/images/${created.id}` } });
        return created;
      }, { isolationLevel: "Serializable" });
      return textResult({ eventId, imageId: image.id, coverImageSaved: true, message: "Immagine ufficiale copiata su S3 e collegata al record esistente." });
    } catch (error) {
      try { await deleteImage(key); } catch { console.error("Pulizia locandina MCP S3 non riuscita"); }
      const code = error instanceof Error ? error.message : "";
      if (code === "COVER_ALREADY_EXISTS") return errorResult("L'evento ha già una copertina. Non è stato modificato.");
      if (code === "EVENT_NOT_FOUND") return errorResult("Evento non trovato. Nessuna modifica applicata.");
      if (code === "EVENT_IMAGE_LIMIT") return errorResult("L'evento ha raggiunto il limite massimo di immagini.");
      console.error("Aggiornamento locandina MCP non riuscito", error);
      return errorResult("Non sono riuscito ad aggiungere la locandina. L'evento non è stato modificato; riprova tra poco.");
    }
  };
  const existingEventImageTool = {
    inputSchema: existingEventImageSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    _meta: { securitySchemes: oauth },
  };
  server.registerTool("update_existing_event_image", {
    ...existingEventImageTool,
    title: "Aggiorna immagine di evento esistente",
    description: "Carica su S3 una locandina autentica o una foto ufficiale specifica dell'evento pubblicata dal Comune o dall'organizzatore e la collega all'evento esistente. Non crea eventi e non sovrascrive una copertina già salvata sul portale. Richiede un account amministratore collegato.",
  }, updateExistingEventImage);
  server.registerTool("add_poster_to_existing_event", {
    ...existingEventImageTool,
    title: "Aggiungi locandina o foto ufficiale a evento esistente",
    description: "Compatibilità: usa update_existing_event_image. Carica su S3 una locandina autentica o una foto ufficiale specifica dell'evento e la collega al record esistente; non crea eventi e non sovrascrive una copertina già salvata sul portale. Richiede un account amministratore collegato.",
  }, updateExistingEventImage);

  server.registerTool("update_existing_event", {
    title: "Aggiorna evento esistente",
    description: "Modifica un evento PENDING o PUBLISHED già trovato con search_existing_events. Consente di correggere dati, sostituire il calendario completo con tutte le tappe verificate o segnare un annullamento. I campi omessi restano invariati. Richiede un amministratore.",
    inputSchema: {
      eventId: z.string().trim().min(1).max(100).describe("ID esatto ottenuto dalla ricerca"),
      title: z.string().trim().min(4).max(120).optional(),
      description: z.string().trim().min(30).max(5000).optional(),
      category: z.string().trim().refine((value) => eventCategories.some((category) => category.name === value)).optional(),
      price: z.string().trim().max(80).nullable().optional(),
      website: z.string().url().max(2048).nullable().optional(),
      contactEmail: z.string().email().max(254).nullable().optional(),
      cancelled: z.literal(true).optional().describe("Imposta CANCELLED solo per un annullamento verificato"),
      schedule: z.object({
        eventType: z.enum(eventTypes),
        comuneId: z.string().trim().max(80).optional(),
        venue: z.string().trim().max(120).optional(),
        onlineUrl: onlineUrlSchema,
        dates: z.array(occurrenceSchema).min(1).max(100),
      }).strict().optional().describe("Calendario completo sostitutivo. Per MULTI_LOCATION indicare comuneId e venue in ogni tappa."),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    _meta: { securitySchemes: oauth },
  }, async ({ eventId, schedule: input, cancelled, ...fields }) => {
    if (!await getMcpAdmin(request)) return errorResult("L'aggiornamento richiede un account amministratore.");
    if (!input && !cancelled && !Object.values(fields).some((value) => value !== undefined)) {
      return errorResult("Indica almeno un campo da aggiornare.");
    }
    if (input) {
      const error = validateSchedule(input);
      if (error) return errorResult(error);
    }
    const schedule = input ? await prepareSchedule(input) : null;
    if (input && !schedule) return errorResult("Uno o più comuni non sono validi.");
    try {
      const result = await prisma.$transaction(async (tx) => {
        const existing = await tx.event.findUnique({ where: { id: eventId }, select: { status: true } });
        if (!existing || ![EventStatus.PENDING, EventStatus.PUBLISHED].some((status) => status === existing.status)) return null;
        const { dates, ...scheduleFields } = schedule ?? { dates: [] };
        const scheduleData = schedule ? {
          ...scheduleFields,
          address: input?.eventType === "MULTI_LOCATION" ? dates[0].address : null,
          latitude: input?.eventType === "MULTI_LOCATION" ? dates[0].latitude : null,
          longitude: input?.eventType === "MULTI_LOCATION" ? dates[0].longitude : null,
          dates: { deleteMany: {}, create: dates },
        } : {};
        return tx.event.update({
          where: { id: eventId },
          data: { ...Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)), ...scheduleData, ...(cancelled ? { status: EventStatus.CANCELLED, featured: false } : {}) },
          select: { id: true, title: true, status: true, eventType: true, updatedAt: true },
        });
      }, { isolationLevel: "Serializable" });
      return result ? textResult(result) : errorResult("Evento non trovato o non aggiornabile. Ricontrolla l'ID.");
    } catch (error) {
      console.error("Aggiornamento evento MCP non riuscito", error);
      return errorResult("Aggiornamento non riuscito. Ricontrolla l'evento prima di riprovare.");
    }
  });

  server.registerTool("set_event_featured", {
    title: "Metti evento in evidenza",
    description: "Aggiorna il flag di evidenza di un evento già presente senza crearne uno nuovo. Usa questa funzione soltanto per Capodanni verificati e dopo la conferma dell'utente. Richiede un account amministratore collegato.",
    inputSchema: {
      eventId: z.string().trim().min(1).max(100).describe("ID esatto ottenuto da search_existing_events"),
      featured: z.boolean().describe("true per inserire in evidenza, false per rimuovere l'evidenza"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false }, _meta: { securitySchemes: oauth },
  }, async ({ eventId, featured }) => {
    const admin = await getMcpAdmin(request);
    if (!admin) return errorResult("L'aggiornamento dell'evidenza richiede il collegamento MCP di un account amministratore.");
    const existing = await prisma.event.findUnique({ where: { id: eventId }, select: { id: true, title: true, status: true, featured: true } });
    if (!existing) return errorResult("Evento non trovato. Ricontrolla l'ID con search_existing_events.");
    if (existing.featured === featured) return textResult({ eventId, title: existing.title, status: existing.status, featured, message: "Il flag di evidenza era già impostato così; nessuna modifica necessaria." });
    const event = await prisma.event.update({ where: { id: eventId }, data: { featured }, select: { id: true, title: true, status: true, featured: true } });
    return textResult({ ...event, message: featured ? "Evento esistente inserito in evidenza." : "Evento rimosso dalla sezione in evidenza." });
  });

  server.registerTool("submit_event", {
    title: "Invia o pubblica evento in base al ruolo",
    description: "Invia una proposta di evento in Sardegna. Prima controlla il catalogo con search_existing_events; il server blocca i probabili doppioni per titolo, comune e data. Il ruolo attivo viene letto dal database durante il salvataggio: gli account ADMIN pubblicano direttamente, gli altri account inviano in revisione. Rispetta l'autorizzazione già data dall'utente nella conversazione. Per l'immagine usa coverImage se è allegata in ChatGPT oppure coverImageUrl con l'URL HTTPS pubblico della locandina o della foto ufficiale specifica dell'evento; il file sarà copiato nella gallery e su S3. Sono accettati JPEG, PNG, WebP o GIF fino a 8 MB. Per sedi fisiche risolvi prima i comuni con search_municipalities. Per il tipo ONLINE serve un URL pubblico, per MULTI_LOCATION almeno due appuntamenti con comune e sede propri. Invia le date ISO 8601 in UTC con suffisso Z, convertendo gli orari locali Europe/Rome; non inventare data, luogo o descrizione.",
    inputSchema: {
      title: z.string().trim().min(4).max(120).describe("Titolo originale dell'evento"),
      titleEn: z.string().trim().max(120).optional().describe("Traduzione inglese, solo se fornita"),
      description: z.string().trim().min(30).max(5000).describe("Descrizione originale dell'evento, almeno 30 caratteri"),
      descriptionEn: z.string().trim().max(5000).optional().describe("Traduzione inglese, solo se fornita"),
      category: z.string().trim().refine((value) => eventCategories.some((category) => category.name === value)).describe("Valore name restituito da list_event_categories"),
      subcategory: z.string().trim().max(80).optional(),
      subcategoryEn: z.string().trim().max(80).optional(),
      eventType: z.enum(eventTypes).describe("SINGLE_DAY, MULTI_DAY, MULTI_LOCATION oppure ONLINE"),
      comuneId: z.string().trim().max(80).optional().describe("Id ottenuto da search_municipalities per SINGLE_DAY e MULTI_DAY"),
      venue: z.string().trim().max(120).optional().describe("Nome della sede per SINGLE_DAY e MULTI_DAY"),
      onlineUrl: onlineUrlSchema.describe("URL http(s) di partecipazione richiesto per ONLINE"),
      dates: z.array(occurrenceSchema).min(1).max(100).describe("Appuntamenti: startsAt e endsAt in ISO 8601 UTC con suffisso Z; per MULTI_LOCATION inserire comuneId e venue in ogni elemento"),
      price: z.string().trim().max(80).optional(),
      priceEn: z.string().trim().max(80).optional(),
      website: z.string().url().max(2048).optional(),
      contactEmail: z.string().email().max(254).optional(),
      coverImage: chatGptFileSchema.optional().describe("Immagine opzionale allegata dall'utente in ChatGPT"),
      coverImageUrl: z.string().trim().url().max(4096).refine((value) => value.startsWith("https://"), "L'immagine deve avere un URL HTTPS").optional().describe("URL HTTPS pubblico diretto alla locandina o alla foto ufficiale specifica dell'evento"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    _meta: { securitySchemes: oauth, "openai/fileParams": ["coverImage"] },
  }, async (data) => {
    const user = await validateMcpAccessToken(request);
    if (!user) {
      const publicOrigin = process.env.NEXT_PUBLIC_SITE_URL || new URL(request.url).origin;
      const metadata = new URL("/.well-known/oauth-protected-resource", publicOrigin).toString();
      return {
        ...errorResult("Per inviare l'evento collega il tuo account SardiniaFestival."),
        _meta: { "mcp/www_authenticate": [`Bearer resource_metadata="${metadata}", error="invalid_token", error_description="Collega il tuo account SardiniaFestival"`] },
      };
    }
    const input = { eventType: data.eventType, dates: data.dates, comuneId: data.comuneId, venue: data.venue, onlineUrl: data.onlineUrl };
    const scheduleError = validateSchedule(input);
    if (scheduleError) return errorResult(scheduleError);
    const schedule = await prepareSchedule(input);
    if (!schedule) return errorResult("Uno o più comuni non sono validi. Cerca nuovamente il comune.");
    if (schedule.comuneId && data.eventType !== "ONLINE") {
      const targetDate = schedule.startsAt;
      const duplicateCandidates = await prisma.event.findMany({
        where: {
          status: { in: [EventStatus.PENDING, EventStatus.PUBLISHED] },
          startsAt: { gte: new Date(targetDate.getTime() - 26 * 60 * 60 * 1000), lte: new Date(targetDate.getTime() + 26 * 60 * 60 * 1000) },
          OR: [{ comuneId: schedule.comuneId }, { dates: { some: { comuneId: schedule.comuneId } } }],
        },
        select: { id: true, title: true, status: true, startsAt: true, comuneId: true, dates: { select: { comuneId: true } } },
        take: 100,
      });
      const duplicate = duplicateCandidates.find((candidate) => {
        const sameCity = candidate.comuneId === schedule.comuneId || candidate.dates.some((date) => date.comuneId === schedule.comuneId);
        return sameCity && romeDate(candidate.startsAt) === romeDate(targetDate) && sameEventTitle(candidate.title, data.title);
      });
      if (duplicate) return errorResult(`Possibile doppione: «${duplicate.title}» è già presente per questo comune e questa data (ID ${duplicate.id}, ${duplicate.status}). Non ho creato una nuova proposta.`);
    }
    let cover: Awaited<ReturnType<typeof fetchCoverImage>> | Awaited<ReturnType<typeof fetchPosterFromUrl>> | null = null;
    if (data.coverImage && data.coverImageUrl) return errorResult("Indica solo uno tra coverImage e coverImageUrl.");
    if (data.coverImage || data.coverImageUrl) {
      try {
        cover = data.coverImage
          ? await fetchCoverImage(data.coverImage)
          : await fetchPosterFromUrl(data.coverImageUrl!);
      } catch (error) {
        const message = error instanceof Error ? error.message : "Download copertina non riuscito.";
        return errorResult(`${message} L'evento non è stato inviato; controlla la locandina e riprova.`);
      }
    }
    const { dates, ...eventSchedule } = schedule;
    const baseSlug = slugify(data.title) || "evento";
    const eventData = {
      title: data.title,
      titleEn: data.titleEn || null,
      slug: `${baseSlug}-${randomBytes(6).toString("hex")}`,
      description: data.description,
      descriptionTranslations: data.descriptionEn ? { en: data.descriptionEn } : {},
      category: data.category,
      subcategory: data.subcategory || null,
      subcategoryEn: data.subcategoryEn || null,
      ...eventSchedule,
      ...(data.eventType === "MULTI_LOCATION" ? { address: dates[0].address, latitude: dates[0].latitude, longitude: dates[0].longitude } : {}),
      dates: { create: dates },
      price: data.price || null,
      priceEn: data.priceEn || null,
      website: data.website || null,
      contactEmail: data.contactEmail || null,
      organizerId: user.id,
    } satisfies Omit<Prisma.EventUncheckedCreateInput, "status">;
    let event: { id: string; status: EventStatus };
    if (cover) {
      const uploadedCover = cover;
      const key = `events/submissions/${randomUUID()}.${uploadedCover.imageType.extension}`;
      try {
        await putImage(key, uploadedCover.bytes, uploadedCover.imageType.type);
        event = await prisma.$transaction(async (tx) => {
          const currentUser = await tx.user.findUnique({ where: { id: user.id }, select: { id: true, role: true, isActive: true } });
          if (!currentUser?.isActive) throw new Error("MCP_USER_INACTIVE");
          const status = currentUser.role === "ADMIN" ? EventStatus.PUBLISHED : EventStatus.PENDING;
          const created = await tx.event.create({ data: { ...eventData, status }, select: { id: true, status: true } });
          const image = await tx.eventImage.create({ data: {
            eventId: created.id,
            objectKey: key,
            contentType: uploadedCover.imageType.type,
            alt: `Immagine evento: ${data.title}`,
            altEn: data.titleEn ? `Event image: ${data.titleEn}` : null,
            isCover: true,
            sortOrder: 0,
          } });
          return tx.event.update({ where: { id: created.id }, data: { image: `/api/images/${image.id}` }, select: { id: true, status: true } });
        }, { isolationLevel: "Serializable" });
      } catch (error) {
        try { await deleteImage(key); } catch { console.error("Pulizia copertina MCP S3 non riuscita"); }
        if (error instanceof Error && error.message === "MCP_USER_INACTIVE") return errorResult("L'account collegato non è più attivo. L'evento non è stato creato.");
        console.error("Invio evento MCP con copertina non riuscito", error);
        return errorResult("Non sono riuscito a salvare l'evento con la copertina. L'evento non è stato inviato; riprova tra poco o invialo senza copertina.");
      }
    } else {
      try {
        event = await prisma.$transaction(async (tx) => {
          const currentUser = await tx.user.findUnique({ where: { id: user.id }, select: { id: true, role: true, isActive: true } });
          if (!currentUser?.isActive) throw new Error("MCP_USER_INACTIVE");
          const status = currentUser.role === "ADMIN" ? EventStatus.PUBLISHED : EventStatus.PENDING;
          return tx.event.create({ data: { ...eventData, status }, select: { id: true, status: true } });
        }, { isolationLevel: "Serializable" });
      } catch (error) {
        if (error instanceof Error && error.message === "MCP_USER_INACTIVE") return errorResult("L'account collegato non è più attivo. L'evento non è stato creato.");
        console.error("Invio evento MCP non riuscito", error);
        return errorResult("Non sono riuscito a salvare l'evento. Non è stato creato; riprova tra poco.");
      }
    }
    const dashboardUrl = process.env.NEXT_PUBLIC_SITE_URL
      ? new URL("/it/dashboard", process.env.NEXT_PUBLIC_SITE_URL).toString()
      : null;
    return textResult({ reference: event.id, status: event.status, dashboardUrl, coverImageSaved: Boolean(cover), message: event.status === EventStatus.PUBLISHED ? `Evento pubblicato direttamente dall'account amministratore${cover ? " con immagine su S3" : ""}.` : `Evento inviato alla redazione${cover ? " con immagine su S3" : ""}; è in revisione e non è pubblicato.` });
  });
  return server;
}

async function handle(request: Request) {
  const server = createServer(request);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true, maxRequestBodySize: 128 * 1024 });
  await server.connect(transport);
  const response = await transport.handleRequest(request);
  response.headers.set("Access-Control-Allow-Origin", "*");
  response.headers.set("Access-Control-Expose-Headers", "MCP-Session-Id, WWW-Authenticate");
  return response;
}

export const POST = handle;
export const GET = handle;
export const DELETE = handle;

export function OPTIONS() {
  return new Response(null, { status: 204, headers: {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, MCP-Protocol-Version, MCP-Session-Id",
    "Access-Control-Expose-Headers": "MCP-Session-Id, WWW-Authenticate",
  } });
}
