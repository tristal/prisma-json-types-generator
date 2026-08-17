"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.onGenerate = onGenerate;
exports.buildColumnDocs = buildColumnDocs;
const tslib_1 = require("tslib");
const promises_1 = tslib_1.__importDefault(require("node:fs/promises"));
const node_path_1 = require("node:path");
const typescript_1 = tslib_1.__importDefault(require("typescript"));
const module_1 = require("./handler/module");
const statement_1 = require("./handler/statement");
const typedsql_1 = require("./handler/typedsql");
const dmmf_1 = require("./helpers/dmmf");
const config_1 = require("./util/config");
const create_signature_1 = require("./util/create-signature");
const declaration_writer_1 = require("./util/declaration-writer");
const prisma_generator_1 = require("./util/prisma-generator");
const source_path_1 = require("./util/source-path");
/** Runs the generator with the given options. */
async function onGenerate(options) {
    try {
        const config = (0, config_1.parseConfig)(options.generator.config);
        const clients = (0, prisma_generator_1.findPrismaClientGenerators)(options.otherGenerators);
        // Run them all in parallel
        await Promise.all(clients.map((client) => generateClient(client, config, options)));
        // Ensures we don't crash the generator process
    }
    catch (error) {
        console.error(error);
    }
}
async function generateClient(prismaClient, config, options) {
    const ext = prismaClient.config.importFileExtension?.toString();
    const isNewClient = (prismaClient.provider.fromEnvVar || prismaClient.provider.value) === 'prisma-client';
    if (isNewClient) {
        const modelsFolder = (0, node_path_1.join)(prismaClient.output.value, 'models');
        const stat = await promises_1.default.stat(modelsFolder).catch(() => null);
        // Models are split into multiple files starting in prisma@6.7
        if (stat?.isDirectory()) {
            for (const modelFile of await promises_1.default.readdir(modelsFolder)) {
                await handleDeclarationFile((0, node_path_1.join)(modelsFolder, modelFile), config, options, ext, true);
            }
            await promises_1.default.writeFile((0, node_path_1.join)(prismaClient.output.value, 'pjtg.ts'), await (0, declaration_writer_1.getNamespacePrelude)({
                namespace: config.namespace,
                isNewClient: true,
                dotExt: ext ? `.${ext}` : ''
            }));
            // Process TypedSQL queries after pjtg.ts is in place
            await handleTypedSqlQueries(prismaClient, config, options, ext, true);
            return;
        }
    }
    const clientOutput = isNewClient
        ? (0, node_path_1.join)(prismaClient.output.value, 'client.ts')
        : (0, source_path_1.buildTypesFilePath)(prismaClient.output.value, config.clientOutput, options.schemaPath);
    await handleDeclarationFile(clientOutput, config, options, ext, false);
    await handleTypedSqlQueries(prismaClient, config, options, ext, isNewClient);
}
async function handleTypedSqlQueries(prismaClient, config, options, importFileExtension, isNewClient) {
    const typedSql = options.typedSql;
    if (!typedSql?.length)
        return;
    const sqlDir = (0, node_path_1.join)(prismaClient.output.value, 'sql');
    const sqlDirStat = await promises_1.default.stat(sqlDir).catch(() => null);
    if (!sqlDirStat?.isDirectory())
        return;
    // Only the queries prisma actually emitted a file for. `sql/` also holds an index and,
    // for the old client, a layout we don't rewrite — so this can legitimately be empty.
    const queries = [];
    for (const query of typedSql) {
        const filepath = (0, node_path_1.join)(sqlDir, `${query.name}.ts`);
        const fileStat = await promises_1.default.stat(filepath).catch(() => null);
        if (fileStat?.isFile()) {
            queries.push({ query, filepath });
        }
    }
    if (queries.length === 0)
        return;
    // Rewritten files import PJTG from a sibling of sql/. The multifile client already
    // wrote it; every other layout needs it created here, and only once we know there is
    // something to rewrite — otherwise we'd leave a stray file in the client output.
    const pjtgPath = (0, node_path_1.join)(prismaClient.output.value, 'pjtg.ts');
    if (!(await promises_1.default.stat(pjtgPath).catch(() => null))) {
        await promises_1.default.writeFile(pjtgPath, await (0, declaration_writer_1.getNamespacePrelude)({
            namespace: config.namespace,
            isNewClient,
            dotExt: importFileExtension ? `.${importFileExtension}` : ''
        }));
    }
    const { columnDocs, ambiguous } = buildColumnDocs(options.dmmf.datamodel.models, config);
    // SQL source files live next to the schema file (e.g. prisma/sql/<queryName>.sql)
    const sqlSourceDir = (0, node_path_1.join)((0, node_path_1.dirname)(options.schemaPath), 'sql');
    for (const { query, filepath } of queries) {
        let sqlAnnotations;
        const sqlSourcePath = (0, node_path_1.join)(sqlSourceDir, `${query.name}.sql`);
        const sqlContent = await promises_1.default.readFile(sqlSourcePath, 'utf-8').catch(() => null);
        if (sqlContent) {
            sqlAnnotations = (0, typedsql_1.parseSqlAnnotations)(sqlContent);
        }
        // Per-query column docs: resolve each column against the model-based map by the kind
        // prisma introspected for it, then overlay any SQL-file annotations so that complex
        // queries with aliases / computed columns are covered.
        const queryColumnDocs = new Map();
        for (const column of query.resultColumns) {
            queryColumnDocs.set(column.name, columnDocs.get((0, typedsql_1.columnDocsKey)(column.typ, column.name)));
        }
        for (const [column, annotation] of sqlAnnotations ?? []) {
            queryColumnDocs.set(column, annotation);
        }
        warnAboutAmbiguousColumns(query, ambiguous, sqlAnnotations);
        await handleTypedSqlDeclarationFile(filepath, query, queryColumnDocs, config, importFileExtension);
    }
}
/**
 * Builds the column → documentation lookup used to type TypedSQL result columns, keyed by
 * `columnDocsKey`: the column's name, qualified by the scalar type it was read from.
 *
 * Every field is registered, not only the `Json` ones: a `String` field annotated
 * `/// [UserIdString]` types its TypedSQL column exactly as it types the model payload. A
 * field with no annotation is registered too, resolving to the same nothing an unannotated
 * `Json` field does, so that a model which does *not* annotate a column is counted as
 * disagreeing with one that does rather than being invisible to the check below.
 *
 * A field is registered under both its `@map` db column name and its prisma field name,
 * because prisma reports result columns by their name *in the query output*: bare
 * `SELECT provider_data` yields the db name, while the usual `SELECT provider_data AS
 * "providerData"` yields the field name. Keying on only one of the two silently misses
 * every query written in the other style.
 *
 * Column names are only unique within a model and prisma does not tell us which table a
 * result column came from, so a column claimed by several models that do not agree on its
 * annotation is reported as ambiguous and left unannotated. Guessing one of them would
 * silently hand out the wrong type; `-- @pjt-type` disambiguates explicitly. Only models
 * that could actually have produced the column collide, since the key carries the scalar
 * type: an annotated `Json` field and a `String` field of the same name are two different
 * columns, and prisma says which one a query returned.
 */
function buildColumnDocs(models, config) {
    const columnDocs = new Map();
    const resolvedTypes = new Map();
    const ambiguous = new Set();
    for (const model of models) {
        for (const field of model.fields) {
            const type = (0, create_signature_1.createType)(field.documentation, config);
            for (const name of new Set([field.dbName ?? field.name, field.name])) {
                const column = `${field.type}:${name}`;
                if (!columnDocs.has(column)) {
                    columnDocs.set(column, field.documentation);
                    resolvedTypes.set(column, type);
                    continue;
                }
                // Models agreeing on the type are not ambiguous, only conflicting ones are
                if (resolvedTypes.get(column) !== type) {
                    ambiguous.add(column);
                }
            }
        }
    }
    for (const column of ambiguous) {
        columnDocs.set(column, undefined);
    }
    return { columnDocs, ambiguous };
}
/** Warns about ambiguous columns a query actually selects and does not itself annotate. */
function warnAboutAmbiguousColumns(query, ambiguous, sqlAnnotations) {
    // Only json columns are worth warning about. An ambiguous column of any other kind keeps
    // the type prisma wrote for it, so nothing got worse; a json column falls back to
    // `unknown`, which is a type the caller has to deal with.
    const unresolved = query.resultColumns
        .filter((column) => column.typ === 'json' || column.typ === 'json-array')
        .filter((column) => ambiguous.has((0, typedsql_1.columnDocsKey)(column.typ, column.name)) && !sqlAnnotations?.has(column.name))
        .map((column) => column.name);
    if (unresolved.length === 0)
        return;
    // Generators talk JSON-RPC over stderr, so stdout (which prisma inherits) is the only
    // stream that actually reaches the user.
    console.log(`prisma-json-types-generator: ${query.name}.sql selects ${unresolved
        .map((column) => `\`${column}\``)
        .join(', ')}, which multiple models annotate differently. ` +
        'Annotate the column in the SQL file to resolve it, e.g. `-- @pjt-type ' +
        `${unresolved[0]} [YourType]\`.`);
}
async function handleTypedSqlDeclarationFile(filepath, query, columnDocs, config, importFileExtension) {
    // TypedSQL files live in sql/ (one level below client output), same as model files in
    // the multifile layout — so multifile=true causes the writer to emit
    // `import type * as PJTG from '../pjtg'`, which is the correct relative path.
    const writer = new declaration_writer_1.DeclarationWriter(filepath, config, true, importFileExtension);
    await writer.load();
    const tsSource = typescript_1.default.createSourceFile(writer.filepath, writer.content, typescript_1.default.ScriptTarget.ESNext, true, typescript_1.default.ScriptKind.TS);
    try {
        (0, typedsql_1.handleTypedSqlFile)(tsSource, writer, query, columnDocs, config);
    }
    catch (error) {
        console.error(error);
    }
    await writer.save();
}
async function handleDeclarationFile(filepath, config, options, importFileExtension, multifile) {
    const writer = new declaration_writer_1.DeclarationWriter(filepath, config, multifile, importFileExtension);
    // Reads the prisma declaration file content.
    await writer.load();
    const tsSource = typescript_1.default.createSourceFile(writer.filepath, writer.content, typescript_1.default.ScriptTarget.ESNext, true, typescript_1.default.ScriptKind.TS);
    const { typeToNameMap, modelMap, knownNoOps } = (0, dmmf_1.extractPrismaModels)(options.dmmf);
    // Handles the prisma namespace.
    tsSource.forEachChild((child) => {
        try {
            if (!multifile) {
                if (child.kind === typescript_1.default.SyntaxKind.ModuleDeclaration) {
                    (0, module_1.handlePrismaModule)(child, writer, modelMap, knownNoOps, typeToNameMap, config);
                }
            }
            else {
                if (typescript_1.default.isStatement(child)) {
                    (0, statement_1.handleStatement)(child, writer, modelMap, typeToNameMap, knownNoOps, config);
                }
            }
        }
        catch (error) {
            console.error(error);
        }
    });
    await writer.save();
}
//# sourceMappingURL=on-generate.js.map