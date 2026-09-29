import { app, errorHandler  } from 'mu';
import services from './config/rules';
import normalizeQuad from './config/normalize-quad';
import bodyParser from 'body-parser';
import { foldChangeSets } from './folding';
import { sendRequest } from './send-request';
import { sendBundledRequest } from './bundle-requests';
import {
  filterChangesetsOnPattern,
  tripleMatchesSpec,
  filterMatchesForOrigin,
  hostnameForEntry
} from './matching';
import {
  DEBUG_DELTA_MATCH,
  DEBUG_DELTA_SEND,
  DEBUG_TRIPLE_MATCHES_SPEC,
  LOG_REQUESTS,
  LOG_SERVER_CONFIGURATION,
} from './env';

// Log server config if requested
if(LOG_SERVER_CONFIGURATION)
  console.log(JSON.stringify( services ));

let index = 0;
const groupedServices = services.reduce((acc, service) => {
  // Create a unique key for the match pattern
  const matchKey = `${normalizeObject(service.match)}${service.options.sendMatchesOnly || false}`;
  if (!acc[matchKey]) {
    acc[matchKey] = [];
  }
  service.index = index++;
  acc[matchKey].push(service);
  return acc;
}, {});


app.get( '/', function( req, res ) {
  res.status(200);
  res.send("Hello, delta notification is running");
} );

app.post( '/', bodyParser.json({limit: '500mb'}), function( req, res ) {
  if( LOG_REQUESTS ) {
    console.log("Logging request body");
    console.log(req.body);
  }

  const changeSets = req.body.changeSets;

  const originalMuCallIdTrail = JSON.parse( req.get('mu-call-id-trail') || "[]" );
  const originalMuCallId = req.get('mu-call-id');
  const muCallIdTrail = JSON.stringify( [...originalMuCallIdTrail, originalMuCallId] );
  const muSessionId = req.get('mu-session-id');

  changeSets.forEach( (change) => {
    ['insert', 'delete', 'effectiveInsert', 'effectiveDelete']
      .map( (key) => {
        change[key] = (change[key] || []).map(normalizeQuad);
      } );
  } );

  informWatchers( changeSets, res, muCallIdTrail, muSessionId );

  res.status(204).send();
} );

// log delta's ignored because of size
app.use((err, req, res, next) => {
  if (err.type === 'entity.too.large') {
    console.warn(`Payload too large for ${req.method} ${req.originalUrl}`);
    return res.status(413).send('Payload too large');
  }

  // Pass other errors to the default handler
  next(err);
});

app.use(errorHandler);

async function informWatchers( changeSets, res, muCallIdTrail, muSessionId ){
  let allInserts = [];
  let allDeletes = [];
  changeSets.forEach( (change) => {
    allInserts = [...allInserts, ...change.insert];
    allDeletes = [...allDeletes, ...change.delete];
  } );
  const changedTriples = [...allInserts, ...allDeletes];

  // Iterate over each unique match pattern
  for (const matchKey in groupedServices) {
    const firstEntry = groupedServices[matchKey][0];
    // can use first entry since it's part of grouping
    const sendMatchesOnly = firstEntry.options.sendMatchesOnly;
    let maybePatternFilteredChangesets = changeSets;
    if (sendMatchesOnly) {
      maybePatternFilteredChangesets = filterChangesetsOnPattern(changeSets, firstEntry);
    }

    const someTripleMatchedSpec = sendMatchesOnly
      ? maybePatternFilteredChangesets.length > 0 // makes the assumption that maybePatternFilteredChangesets has no empty change sets
      : changedTriples.some((triple) =>
          tripleMatchesSpec(triple, firstEntry.match)
        );
  
    if( someTripleMatchedSpec ) {
      const matchingServices = groupedServices[matchKey];
      matchingServices.forEach( async (entry) => {
        if( DEBUG_TRIPLE_MATCHES_SPEC )
          console.log(`Triple matches spec? ${someTripleMatchedSpec}`);  
        // for each entity
        if( DEBUG_DELTA_MATCH )
          console.log(`Checking if we want to send to ${entry.callback.url}`);
        const originFilteredChangeSets = await filterMatchesForOrigin( maybePatternFilteredChangesets, entry );

        if ( originFilteredChangeSets.length > 0 ) {
          if( DEBUG_TRIPLE_MATCHES_SPEC && entry.options.ignoreFromSelf )
            console.log(`There are ${originFilteredChangeSets.length} change sets not from ${hostnameForEntry( entry )}`);

          // inform matching entities
          if( DEBUG_DELTA_SEND )
            console.log(`Going to send ${entry.callback.method} to ${entry.callback.url}`);

          if( entry.options?.gracePeriod ) {
            sendBundledRequest(entry, originFilteredChangeSets, muCallIdTrail, muSessionId);
          } else {
            const foldedChangeSets = foldChangeSets( entry, originFilteredChangeSets );
            sendRequest( entry, foldedChangeSets, muCallIdTrail, muSessionId );
          }
        }
      });
    }
  }
}

/**
 * Normalizes an object by sorting its keys and converting it to a string.
 * RegExp values are converted to their string form, so match patterns
 * that differ only in regex still get different keys.
 *
 * @param {Object} obj - The object to normalize.
 * @returns {string} A string representation of the normalized object.
 */
function normalizeObject(obj) {
  const sortedObject = Object.keys(obj)
    .sort()
    .reduce((acc, key) => {
      acc[key] = obj[key];
      return acc;
    }, {});
  return JSON.stringify(sortedObject, serializeRegExp);
}

/**
 * JSON.stringify replacer that returns the string form of a RegExp.
 * Without it, JSON.stringify serializes every RegExp as {}.
 *
 * @param {string} key - The key of the value being serialized.
 * @param {*} value - The value being serialized.
 * @returns {*} The string form of a RegExp, or the value itself.
 */
function serializeRegExp(key, value) {
  return value instanceof RegExp ? value.toString() : value;
}
