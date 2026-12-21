// Rendered only for work hooks. Both hashes must cover the same pack.
function verifyPair(packRoot, name) {
  const reader = resolve(packRoot, 'scripts/workbench-install.mjs');
  if (createHash('sha256').update(readFileSync(reader)).digest('hex') !== 'PAIR_READER_SHA256')
    throw new Error('Workbench, ' + name + ': изменилась проверка установки. Восстановите установку и примите актуальную публикацию.');
}
