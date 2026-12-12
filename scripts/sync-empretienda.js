const fs = require("fs");
const path = require("path");

const HTML_PATH = path.join(__dirname, "..", "index.html");
const STATE_PATH = path.join(__dirname, "empretienda-sync-state.json");

const URLS = {
  realSize: "https://copasmundiales.empretienda.com.ar/general/copa-del-mundo-tamano-real-version-pintada",
  mini: "https://copasmundiales.empretienda.com.ar/general/mini-copa-del-mundo-18-cm",
};

const PRICE_RE = /\$[0-9]{1,3}(?:\.[0-9]{3})*,[0-9]{2}/g;
const STATS_RE = /(\d+)\s*años de experiencia y más de\s*(\d+)\s*entregas/;

// Mes de envío: Empretienda lo dice en la descripción de la copa tamaño real ("LA COMPRA SE ENVIA DURANTE
// EL MES DE NOVIEMBRE"). La landing lo repite en dos frases; si se reescriben, hay que cambiar estas
// expresiones también (el control final avisa si no las encuentra).
const MESES = "enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre";
const MES_ENVIO_RE = new RegExp(`LA COMPRA SE ENVIA DURANTE EL MES DE\\s+(${MESES})\\b`, "i");
const FRASES_MES_ENVIO = [
  { label: "Mes de envío (pregunta frecuente)", re: new RegExp(`(Los pedidos se despachan durante el mes de )(${MESES})(, en orden de reserva)`) },
  { label: "Mes de envío (cierre)", re: new RegExp(`(Los pedidos se envían durante )(${MESES})(, en orden de reserva)`) },
];

// Datos para Google (JSON-LD, producto): el precio de lista de la copa tamaño real sale del mismo precio
// de Empretienda ("$230.000,00" -> "230000.00"). Si el bloque no está en index.html, solo se avisa.
const LD_RE = /(<script type="application\/ld\+json" id="ld-producto">)([\s\S]*?)(<\/script>)/;

function precioParaJsonLd(precio) {
  return precio.replace("$", "").replace(/\./g, "").replace(",", ".");
}

// Precios de una página de producto: el primero es el de lista; el que sigue a "cuotas sin interés de" es la
// cuota; cualquier otro es el precio con transferencia. Es opcional: del 2/12 al 12/12/2026 Empretienda no mostró el
// 10% OFF con transferencia; si desaparece se saltea, y si vuelve el control avisa cuando la página no lo muestra.
function leerPrecios(pagina) {
  const precios = pagina.match(PRICE_RE) || [];
  const texto = pagina.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
  const cuota = (texto.match(/cuotas sin inter(?:é|e|&eacute;)s de\s*(\$[0-9.]+,[0-9]{2})/i) || [])[1] || null;
  const lista = precios[0] || null;
  const transferencia = precios.find((p) => p !== lista && p !== cuota) || null;
  return { lista, cuota, transferencia };
}

function formatThousands(n) {
  return Number(n).toLocaleString("es-AR");
}

async function fetchText(url) {
  const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0 (sync bot; copasmundiales-landing)" } });
  if (!res.ok) throw new Error(`Fetch falló (${res.status}) para ${url}`);
  return res.text();
}

async function main() {
  const state = JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
  let html = fs.readFileSync(HTML_PATH, "utf8");

  const [realHtml, miniHtml] = await Promise.all([fetchText(URLS.realSize), fetchText(URLS.mini)]);

  const realPrices = leerPrecios(realHtml);
  const miniPrices = leerPrecios(miniHtml);
  const statsMatch = realHtml.match(STATS_RE);
  const mesMatch = realHtml.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").match(MES_ENVIO_RE);

  if (!realPrices.lista || !realPrices.cuota) throw new Error("No pude leer el precio y la cuota de la copa tamaño real en Empretienda (¿cambió el diseño de la página?)");
  if (!miniPrices.lista) throw new Error("No pude leer el precio de la mini copa en Empretienda (¿cambió el diseño de la página?)");
  if (!statsMatch) throw new Error('No pude leer "años de experiencia / entregas" en Empretienda (¿cambió el texto?)');

  const fresh = {
    realSize: { listPrice: realPrices.lista, transferPrice: realPrices.transferencia, installment: realPrices.cuota },
    mini: { listPrice: miniPrices.lista, transferPrice: miniPrices.transferencia },
    aniosExperiencia: statsMatch[1],
    entregas: "+" + formatThousands(statsMatch[2]),
    // Si Empretienda dejara de decir el mes, no se frena la actualización de precios: queda en el control final.
    mesEnvio: mesMatch ? mesMatch[1].toLowerCase() : null,
  };

  const changes = [];
  let changed = false;

  function applyGlobalReplace(label, oldVal, newVal) {
    if (oldVal === newVal || !oldVal || !newVal) return; // sin precio de un lado (p. ej. transferencia que ya no existe): nada que reemplazar
    if (!html.includes(oldVal)) {
      changes.push(`AVISO: no encontré "${oldVal}" (${label}) en index.html — no se pudo actualizar solo, revisar a mano.`);
      return;
    }
    html = html.split(oldVal).join(newVal);
    changes.push(`${label}: ${oldVal} -> ${newVal}`);
    changed = true;
  }

  applyGlobalReplace("Precio lista (tamaño real)", state.realSize.listPrice, fresh.realSize.listPrice);
  applyGlobalReplace("Precio transferencia (tamaño real)", state.realSize.transferPrice, fresh.realSize.transferPrice);
  applyGlobalReplace("Cuota (tamaño real)", state.realSize.installment, fresh.realSize.installment);
  applyGlobalReplace("Precio lista (mini)", state.mini.listPrice, fresh.mini.listPrice);
  applyGlobalReplace("Precio transferencia (mini)", state.mini.transferPrice, fresh.mini.transferPrice);
  applyGlobalReplace("Entregas", state.entregas, fresh.entregas);

  // "años de experiencia" necesita reemplazo con contexto: un número corto y suelto como
  // "24" no es seguro de reemplazar globalmente (podría pisar valores de CSS u otros números).
  if (state.aniosExperiencia !== fresh.aniosExperiencia) {
    const anchorRe = new RegExp(
      `(<p class="stat-num"[^>]*>)${state.aniosExperiencia}(</p>\\s*<p class="stat-label"[^>]*>años de experiencia</p>)`
    );
    if (anchorRe.test(html)) {
      html = html.replace(anchorRe, `$1${fresh.aniosExperiencia}$2`);
      changes.push(`Años de experiencia (stat): ${state.aniosExperiencia} -> ${fresh.aniosExperiencia}`);
      changed = true;
    } else {
      changes.push('AVISO: no encontré el bloque de stats "años de experiencia" para actualizar solo — revisar a mano.');
    }
    applyGlobalReplace("Años de experiencia (frase)", `${state.aniosExperiencia} años de experiencia`, `${fresh.aniosExperiencia} años de experiencia`);
  }

  // Mes de envío: se reemplaza por contexto (la frase completa), no el nombre del mes suelto.
  if (fresh.mesEnvio) {
    for (const { label, re } of FRASES_MES_ENVIO) {
      const m = html.match(re);
      if (m && m[2] !== fresh.mesEnvio) {
        html = html.replace(re, `$1${fresh.mesEnvio}$3`);
        changes.push(`${label}: ${m[2]} -> ${fresh.mesEnvio}`);
        changed = true;
      }
    }
  }

  // Datos para Google (JSON-LD): mismo precio de lista que la página.
  let ldError = null;
  const ldMatch = html.match(LD_RE);
  if (!ldMatch) {
    changes.push('AVISO: no encontré el bloque JSON-LD id="ld-producto" en index.html (datos para Google) — no se actualizó.');
  } else {
    try {
      const ld = JSON.parse(ldMatch[2]);
      if (!ld.offers) throw new Error('no tiene "offers"');
      const precioLd = precioParaJsonLd(fresh.realSize.listPrice);
      if (ld.offers.price !== precioLd) {
        const anterior = ld.offers.price;
        ld.offers.price = precioLd;
        html = html.replace(LD_RE, (_m, abre, _json, cierra) => `${abre}\n${JSON.stringify(ld, null, 2)}\n${cierra}`);
        changes.push(`Precio en los datos para Google (JSON-LD): ${anterior} -> ${precioLd}`);
        changed = true;
      }
    } catch (e) {
      ldError = `Datos para Google (JSON-LD): no pude leer el bloque (${e.message})`;
    }
  }

  // Control final, en cada corrida: la página tiene que mostrar exactamente lo que dice Empretienda.
  // Si algo no cuadra, el script falla (la corrida queda en rojo y GitHub avisa por mail) en vez de
  // dejar un aviso que al día siguiente desaparece.
  const problemas = [];
  if (ldError) problemas.push(ldError);
  const debeEstar = [
    ["Precio lista (tamaño real)", fresh.realSize.listPrice],
    ["Precio transferencia (tamaño real)", fresh.realSize.transferPrice],
    ["Cuota (tamaño real)", fresh.realSize.installment],
    ["Precio lista (mini)", fresh.mini.listPrice],
    ["Precio transferencia (mini)", fresh.mini.transferPrice],
    ["Entregas", fresh.entregas],
    ["Años de experiencia (frase)", `${fresh.aniosExperiencia} años de experiencia`],
  ];
  for (const [label, valor] of debeEstar) {
    if (!valor) continue; // precio que Empretienda hoy no muestra (transferencia)
    if (!html.includes(valor)) problemas.push(`${label}: la página no muestra "${valor}"`);
  }
  const statRe = new RegExp(
    `<p class="stat-num"[^>]*>${fresh.aniosExperiencia}</p>\\s*<p class="stat-label"[^>]*>años de experiencia</p>`
  );
  if (!statRe.test(html)) problemas.push(`Años de experiencia (stat): no encontré el bloque con "${fresh.aniosExperiencia}"`);
  if (!fresh.mesEnvio) {
    problemas.push('No pude leer el mes de envío en Empretienda ("LA COMPRA SE ENVIA DURANTE EL MES DE ..."): ¿cambió el texto?');
  } else {
    for (const { label, re } of FRASES_MES_ENVIO) {
      const m = html.match(re);
      if (!m) problemas.push(`${label}: no encontré la frase en la página`);
      else if (m[2] !== fresh.mesEnvio) problemas.push(`${label}: la página dice "${m[2]}" y Empretienda "${fresh.mesEnvio}"`);
    }
  }
  const preciosValidos = new Set([...Object.values(fresh.realSize), ...Object.values(fresh.mini)].filter(Boolean));
  const preciosDeMas = [...new Set(html.match(PRICE_RE) || [])].filter((p) => !preciosValidos.has(p));
  if (preciosDeMas.length) problemas.push(`La página muestra precios que no están en Empretienda: ${preciosDeMas.join(", ")}`);

  // El estado guarda siempre lo último que mostró Empretienda (también si dejó de mostrar el precio con transferencia)
  if (changed || JSON.stringify([state.realSize, state.mini]) !== JSON.stringify([fresh.realSize, fresh.mini])) {
    state.realSize = fresh.realSize;
    state.mini = fresh.mini;
    state.aniosExperiencia = fresh.aniosExperiencia;
    state.entregas = fresh.entregas;
    state.lastChanged = new Date().toISOString();
    fs.writeFileSync(HTML_PATH, html, "utf8");
  }
  state.lastChecked = new Date().toISOString();
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2) + "\n", "utf8");

  console.log(changed ? "CAMBIOS DETECTADOS:" : "Sin cambios respecto a Empretienda.");
  changes.forEach((c) => console.log(" - " + c));

  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `changed=${changed}\n`);
  }

  if (problemas.length) {
    console.error("ERROR: la landing no coincide con Empretienda, revisar a mano:");
    problemas.forEach((p) => console.error(" - " + p));
    process.exit(1);
  }
  console.log("Control OK: la landing muestra los mismos precios y datos que Empretienda.");
}

main().catch((err) => {
  console.error("ERROR:", err.message);
  process.exit(1);
});
