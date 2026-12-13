// First part of each work hook. Probe bundles have no dependency on
// an installed pair. The session guard that follows still owns access.
if (process.argv[2] === '--workbench') {
  try {
    const file = resolve(import.meta.dirname, '../../workbench/ready.json');
    const { packRoot } = JSON.parse(readFileSync(file, 'utf8'));
    const reader = resolve(packRoot, 'scripts/workbench-install.mjs');
    if (createHash('sha256').update(readFileSync(reader)).digest('hex') !== 'PAIR_READER_SHA256')
      throw new Error('изменилась проверка установки');
    const { verifyWorkPair } = await import(pathToFileURL(reader));
    verifyWorkPair(file);
  } catch (error) {
    console.error(`Workbench, ${process.argv[3]}: неполный комплект. ${error.message} Восстановите установку и откройте новый чат.`);
    process.exit(2);
  }
}
