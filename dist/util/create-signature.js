"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.findTypeAnnotation = findTypeAnnotation;
exports.createType = createType;
const type_parser_1 = require("../helpers/type-parser");
/**
 * Finds the first type annotation within a doc-comment, or null when there is none.
 *
 * Description can be a multi-line string like:
 *   '@DtoCastType(Customization, ../../types, Customization)\n' +
 *   '[CustomizationType]'
 * So we need to find the correct line to parse
 */
function findTypeAnnotation(description) {
    if (!description) {
        return null;
    }
    for (const line of description.split('\n')) {
        const parsed = (0, type_parser_1.parseTypeSyntax)(line);
        if (parsed) {
            return parsed;
        }
    }
    return null;
}
/** Creates the new signature for the provided type. */
function createType(description, config) {
    const parsed = findTypeAnnotation(description);
    // Defaults to unknown always, config.allowAny is handled before this function
    if (!parsed) {
        return 'unknown';
    }
    // Literal types, just return the type
    if (parsed.literal) {
        return `(${parsed.type})`;
    }
    // If we should use a type as global type map
    if (config.useType) {
        return `${config.namespace}.${config.useType}[${JSON.stringify(parsed.type)}]`;
    }
    // Just return the type
    return `${config.namespace}.${parsed.type}`;
}
//# sourceMappingURL=create-signature.js.map