import { writeDialectArtifactFiles } from '../../src/server/db/schemaArtifactGenerator.js';
import {
  buildSchemaContractFromSqliteMigrations,
  writeSchemaContractFile,
} from '../../src/server/db/schemaContract.js';

// 从迁移历史生成固定基线，重复运行不能抹掉已签入的扩容语句。
const previousContract = buildSchemaContractFromSqliteMigrations(undefined, '0028_proxy_request_outcomes.sql');
const contract = writeSchemaContractFile();
writeDialectArtifactFiles(contract, previousContract);
const tableCount = Object.keys(contract.tables).length;

console.log(`[schema:contract] wrote ${tableCount} tables and dialect artifacts`);
