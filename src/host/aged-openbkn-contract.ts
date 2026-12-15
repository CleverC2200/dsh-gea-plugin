export const AGED_INVENTORY_AGENT_CODE = "aged-inventory";
export const AGED_OPENBKN_TOOL = "gea_aged_openbkn";
export const OPENBKN_SOURCES = {
  production: "2130245400285147137",
  test: "2127630149952188417",
} as const;
export const OPENBKN_METHODS = [
  "bkn_start_interaction",
  "bkn_finish_interaction",
  "list_knowledge_networks",
  "get_kn_detail",
  "get_object_types",
  "get_relation_types",
  "search_schema",
  "search_instance",
  "query_object_instance",
  "query_instance_subgraph",
  "explore_subgraph",
] as const;
