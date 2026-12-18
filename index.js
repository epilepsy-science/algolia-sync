const dotenv = require("dotenv");
dotenv.config();

const fetch = require("node-fetch");
const algoliasearch = require("algoliasearch");

const client = algoliasearch(
  process.env.ALGOLIA_APP_ID,
  process.env.ALGOLIA_ADMIN_KEY
);
const index = client.initIndex(process.env.ALGOLIA_INDEX);
const limit = Number(process.env.DISCOVER_API_LIMIT) || 0;
const discoverApi = process.env.DISCOVER_API;
const searchTerm = process.env.SEARCH_TERM || "epilepsy";
const filterTags = process.env.FILTER_TAGS ? process.env.FILTER_TAGS.split(",").map(t => t.trim().toLowerCase()) : [];

// Algolia rejects any record larger than this, and one oversized record fails the whole upload
const ALGOLIA_MAX_RECORD_BYTES = 10000;

// Only these dataset fields are sent to Algolia, to keep records under the size limit.
// They are the fields the epilepsy.science frontend reads from search results
// (DatasetCard, facets, stats) plus `doi` so people can search by it.
// If the frontend starts showing another field from search results, add it here.
// `contributors` is handled separately in toAlgoliaRecord.
const FIELDS_SENT_TO_ALGOLIA = [
  "id",
  "name",
  "description",
  "doi",
  "banner",
  "fileCount",
  "size",
  "recordCount",
  "license",
  "embargo",
  "embargoReleaseDate",
  "sponsorship",
  "tags",
  "ownerFirstName",
  "ownerLastName",
  "updatedAt",
  "revisedAt",
  "versionPublishedAt",
];

/**
 * Fetch one page of Discover search results, throwing on HTTP errors
 * so a failed request can never lead to a partial index
 * @param {String} query
 * @param {Number} offset
 * @returns {Promise<Object>} { datasets, totalCount }
 */
const fetchDatasetsPage = async (query, offset) => {
  const response = await fetch(
    `${discoverApi}/search/datasets?limit=${limit}&offset=${offset}&query=${query}`
  );
  if (!response.ok) {
    throw new Error(`Discover API returned ${response.status} for offset ${offset}`);
  }
  return response.json();
};

/**
 * Get datasets from Discover, including pagination if needed
 * @param {Number} offset
 * @returns {Promise<Array>}
 */
const getDatasets = async (offset = 0) => {
  console.log(`## Fetching datasets ${offset} - ${limit + offset}`);

  const { datasets, totalCount } = await fetchDatasetsPage(searchTerm, offset);

  console.log(`## Datasets retrieved: ${datasets.length}`);

  if (totalCount > limit + offset) {
    return datasets.concat(await getDatasets(offset + limit));
  } else {
    return datasets;
  }
};

/**
 * Get all datasets from Discover and filter by tags
 * @param {Number} offset
 * @returns {Promise<Array>}
 */
const getDatasetsByTags = async (offset = 0) => {
  console.log(`## Fetching all datasets for tag filtering ${offset} - ${limit + offset}`);

  const { datasets, totalCount } = await fetchDatasetsPage("", offset);

  console.log(`## Datasets retrieved: ${datasets.length}`);

  const remaining = totalCount > limit + offset
    ? await getDatasetsByTags(offset + limit)
    : [];

  return datasets.concat(remaining);
};

/**
 * Build the Algolia record for a dataset: `objectID` plus only the fields we need.
 * Contributors are reduced to names, which the search and the Contributors facet use.
 * @param {Object} dataset
 * @returns {Object}
 */
const toAlgoliaRecord = (dataset) => {
  const record = { objectID: dataset.id };
  for (const fieldName of FIELDS_SENT_TO_ALGOLIA) {
    if (dataset[fieldName] !== undefined) {
      record[fieldName] = dataset[fieldName];
    }
  }
  record.contributors = (dataset.contributors || []).map(({ firstName, lastName }) => ({
    firstName,
    lastName,
  }));
  return record;
};

/**
 * Populate Algolia by first getting all datasets,
 * transforming them into trimmed records keyed by `objectID`
 * and using the Algolia client to replace all objects
 */
const populateAlgolia = async () => {
  const searchResults = await getDatasets();

  let tagResults = [];
  if (filterTags.length) {
    const allDatasets = await getDatasetsByTags();
    tagResults = allDatasets.filter((dataset) =>
      dataset.tags && dataset.tags.some((tag) => filterTags.includes(tag.toLowerCase()))
    );
    console.log(`## Datasets matching tags [${filterTags}]: ${tagResults.length}`);
  }

  const datasetsMap = new Map();
  for (const dataset of [...searchResults, ...tagResults]) {
    datasetsMap.set(dataset.id, dataset);
  }
  const datasets = Array.from(datasetsMap.values());
  if (!datasets.length) {
    throw new Error("No datasets found, Algolia not populated");
  }

  // Skip any record that is still too big, so one dataset can't block the whole sync
  const records = [];
  for (const dataset of datasets) {
    const record = toAlgoliaRecord(dataset);
    const recordBytes = Buffer.byteLength(JSON.stringify(record));
    if (recordBytes > ALGOLIA_MAX_RECORD_BYTES) {
      // `::warning::` makes GitHub Actions show this as a yellow annotation on the run summary
      console.log(
        `::warning title=Dataset skipped in Algolia::Dataset ${dataset.id} was not indexed, record is ${recordBytes} bytes (limit ${ALGOLIA_MAX_RECORD_BYTES}). Trim more fields in FIELDS_SENT_TO_ALGOLIA.`
      );
      continue;
    }
    records.push(record);
  }

  const { objectIDs } = await index.replaceAllObjects(records);
  console.log(`## Algolia populated with ${records.length} of ${datasets.length} datasets`);
  console.log(objectIDs);
};

// Any error fails the GitHub Actions job, so problems show up as a red X instead of a silent pass
populateAlgolia().catch((error) => {
  console.error("## Sync failed:", error);
  process.exitCode = 1;
});
