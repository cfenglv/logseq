'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const {pathToFileURL} = require('node:url');

// Resolve a registered attachment through the same size, digest and Worker
// restore operations used when the desktop opens a PDF in this graph.
module.exports = async function readPdf(utils,resources, repo, paper, assets, options, restore) {
  if (!assets.length) throw Error('This paper has no registered PDF.');
  if (assets.length > 1 && !options.asset)
    return {ref:paper, attachments:assets.map(({id,label}) => ({id,label}))};
  const asset = options.asset ? assets.find(a => a.id === options.asset) : assets[0];
  if (!asset || asset.external || !asset.checksum) throw Error('A registered local PDF is required.');
  const file = path.join(utils.get_graph_dir(repo), 'assets', asset.id + '.pdf');
  const matches = () => utils._LT_file_content_matches_QMARK_(file, asset.size, asset.checksum);
  if (!await matches()) {
    if (!asset.remote) throw Error('The registered PDF is missing or has changed.');
    await restore(asset.id);
    if (!await matches()) throw Error('The registered PDF could not be restored and verified.');
  }
  const pdfjs = await import(pathToFileURL(path.join(resources, 'js/pdfjs/pdf.mjs')).href);
  const loading = pdfjs.getDocument({data:new Uint8Array(await fs.readFile(file)), isEvalSupported:false});
  try {
    const doc = await loading.promise;
    const page = options.page ?? 1;
    if (!Number.isInteger(page) || page < 1 || page > doc.numPages) throw Error('Page is outside this PDF.');
    const content = await (await doc.getPage(page)).getTextContent();
    const text = content.items.map(item => typeof item.str === 'string' ? item.str + (item.hasEOL ? '\n' : ' ') : '').join('').trim();
    if (!text) throw Error('There is no readable text on this PDF page.');
    return {ref:{...paper, label:paper.label + ' · p. ' + page, asset:asset.id, pdfPage:page},
      page, pages:doc.numPages, text};
  } finally { await loading.destroy(); }
};
