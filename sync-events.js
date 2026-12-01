const fs = require("fs");

const {
  EVENTS_API,
  GEOCLIENT_API_KEY,
  OUTPUT_FILENAME,
  WEEK_FILTER,
  FALLBACK_DISTRICT,
  fallbackDistrictTypes,
} = require("./scripts/config");
const {
  fetchAll,
  loadReferenceData,
  fetchSegment,
  fetchIntersection,
} = require("./scripts/fetch");
const {
  parseStreetSegment,
  getSportCode,
  parseFacilityText,
  normalizeFieldId,
  removeHouseNumber,
  getCleanedName,
  getNameVariants,
} = require("./scripts/parsers");
const { geometryArea } = require("./scripts/geometry");

if (!GEOCLIENT_API_KEY) {
  console.error(
    "Geoclient API key must be added to .env file: GEOCLIENT_API_KEY=<KEY_VALUE>",
  );
  process.exit(1);
}

const BOROUGH_LETTERS = {
  MANHATTAN: "M",
  BRONX: "X",
  BROOKLYN: "B",
  QUEENS: "Q",
  "STATEN ISLAND": "R",
};

const fetchedIntersections = new Map();

async function getIntersection(onStreet, crossStreet, borough) {
  const key = `${borough}|${onStreet}|${crossStreet}`;
  if (!fetchedIntersections.has(key)) {
    let point = null;
    try {
      const intersection = (
        await fetchIntersection(onStreet, crossStreet, borough)
      )?.intersection;
      point = getPoint(intersection?.latitude, intersection?.longitude);
    } catch (err) {
      console.error("fetchIntersection error for", onStreet, crossStreet, err);
    }
    fetchedIntersections.set(key, point);
  }
  return fetchedIntersections.get(key);
}

// [longitude, latitude], or null if either is missing:
function getPoint(latitude, longitude) {
  const point = [parseFloat(longitude), parseFloat(latitude)];
  return point.some(Number.isNaN) ? null : point;
}

async function getSegmentCoordinates(onStreet, fromStreet, toStreet, borough) {
  let segment = null;
  try {
    segment = (await fetchSegment(onStreet, fromStreet, toStreet, borough))
      ?.blockface;
  } catch (err) {
    console.error("fetchSegment error for", onStreet, err);
  }
  let from = getPoint(
    segment?.latitudeOfFromIntersection,
    segment?.longitudeOfFromIntersection,
  );
  let to = getPoint(
    segment?.latitudeOfToIntersection,
    segment?.longitudeOfToIntersection,
  );

  if (!from || !to) {
    from = await getIntersection(onStreet, fromStreet, borough);
    to = await getIntersection(onStreet, toStreet, borough);
  }
  return from && to ? [from, to] : null;
}

async function getSegmentFeature(
  { onStreet: street, fromStreet, toStreet },
  borough,
  event,
) {
  borough = borough || "Manhattan";

  // The street name can have a label in front of it, so if the whole name
  // fails, drop words from the front until it matches a street name:
  const words = removeHouseNumber(street).split(" ");
  for (let i = 0; i < words.length; i++) {
    const onStreet = words.slice(i).join(" ");
    if (i > 0 && !(await getIntersection(onStreet, fromStreet, borough)))
      continue;

    const coordinates = await getSegmentCoordinates(
      onStreet,
      fromStreet,
      toStreet,
      borough,
    );
    if (coordinates) {
      return {
        type: "Feature",
        geometry: { type: "LineString", coordinates: coordinates },
        properties: {
          display_name: `${onStreet} (${fromStreet} to ${toStreet})`,
          event_id: event.event_id,
          event_name: event.event_name,
          street: onStreet,
          from: fromStreet,
          to: toStreet,
          borough,
        },
      };
    }
  }
  return null;
}

function getPropertyNames(eventProperty) {
  const propertyNames = [
    eventProperty,
    eventProperty.replace(/\s*\([^)]*\)\s*$/, "").trim(), // remove parenthetical suffix from name
  ]
    .flatMap((name) => name.split("/").map((s) => s.trim())) // if two names separated by /, try both
    .map((name) => name.toLowerCase())
    .filter(Boolean);

  return [...new Set(propertyNames)];
}

function getParkIdsForProperty(eventProperty, parksPropertiesData) {
  const candidates = getPropertyNames(eventProperty);

  return parksPropertiesData
    .filter((property) => {
      const signname = property.properties.signname?.trim().toLowerCase();
      return candidates.some(
        (c) =>
          signname === c || signname?.startsWith(c) || signname?.includes(c),
      );
    })
    .map((property) => property.properties.gispropnum);
}

function getPotentialParkIds(
  features,
  parkName,
  nameFields,
  { ignoreDirections = false, partial = false } = {},
) {
  const clean = (name) => getCleanedName(name, { ignoreDirections });
  const locationNames = getNameVariants(parkName).map(clean).filter(Boolean);

  const matches = features.filter((feature) => {
    const featureNames = nameFields
      .flatMap((field) => getNameVariants(feature.properties[field]))
      .map(clean)
      .filter(Boolean);
    return featureNames.some((featureName) =>
      locationNames.some((locationName) =>
        partial
          ? ` ${featureName} `.includes(` ${locationName} `) // whole words only
          : featureName === locationName,
      ),
    );
  });
  return [...new Set(matches.map((f) => f.properties.gispropnum))];
}

function findParkId(parkName, boroughLetter, features, nameFields) {
  const candidates = features.filter(
    (f) =>
      f.properties.areatype !== "Road" &&
      (!boroughLetter || f.properties.borough === boroughLetter),
  );
  const wholeParks = candidates.filter(
    (f) => f.properties.areatype === "Whole Park",
  );

  // Strictest first; stop at the first that finds any park:
  let ids = getPotentialParkIds(wholeParks, parkName, ["propertyname"]);
  if (ids.length === 0)
    ids = getPotentialParkIds(candidates, parkName, nameFields);
  if (ids.length === 0)
    ids = getPotentialParkIds(candidates, parkName, nameFields, {
      ignoreDirections: true,
    });
  if (ids.length === 0)
    ids = getPotentialParkIds(candidates, parkName, nameFields, {
      ignoreDirections: true,
      partial: true,
    });

  // More than one park means the name is ambiguous, so don't guess:
  return ids.length === 1 ? ids[0] : null;
}

function getParkByName(
  parkName,
  borough,
  parksPermitAreasData,
  parksPropertiesData,
) {
  const boroughLetter = BOROUGH_LETTERS[borough?.toUpperCase()];
  const parkId =
    findParkId(parkName, boroughLetter, parksPermitAreasData, [
      "propertyname",
      "name",
    ]) ||
    findParkId(parkName, boroughLetter, parksPropertiesData, ["signname"]);
  if (!parkId) return null;

  const permitAreas = parksPermitAreasData.filter(
    (f) => f.properties.gispropnum === parkId,
  );
  const property = parksPropertiesData.find(
    (f) => f.properties.gispropnum === parkId,
  );
  const wholePark = permitAreas.find(
    (f) => f.properties.areatype === "Whole Park",
  );

  // Use the most complete shape the park has:
  if (wholePark) {
    return {
      type: "Feature",
      geometry: wholePark.geometry,
      properties: {
        ...wholePark.properties,
        display_name: wholePark.properties.propertyname,
        approximate: true,
      },
    };
  }
  if (property) {
    return {
      type: "Feature",
      geometry: property.geometry,
      properties: {
        system: `park:${parkId}`,
        gispropnum: parkId,
        display_name: property.properties.signname,
        approximate: true,
      },
    };
  }
  if (permitAreas.length > 0) {
    return {
      type: "Feature",
      geometry: permitAreas[0].geometry,
      properties: {
        ...permitAreas[0].properties,
        display_name: permitAreas[0].properties.propertyname,
        approximate: true,
      },
    };
  }
  return null;
}

function getFacilityByName(
  eventProperty,
  eventFacility,
  athleticFacilitiesData,
  parksPropertiesData,
) {
  // For athletic facility lookup:
  // Get park ids matching the property name in the location string.
  const parkIds = getParkIdsForProperty(eventProperty, parksPropertiesData);
  if (parkIds.length === 0) return null;

  // Parse location string into sport code and field number.
  const parsedFacility = parseFacilityText(eventFacility);
  if (!parsedFacility) return null;
  const code = getSportCode(parsedFacility.sportName);
  if (!code) return null;
  const fieldId = parsedFacility.fieldId;

  // Filter Athletic Facilities by those park ids
  const candidates = athleticFacilitiesData.filter((facility) =>
    parkIds.includes(facility.properties.gispropnum),
  );

  // Match the specific field by sport code and field number.
  const sportMatches = candidates.filter(
    (f) => f.properties.primary_sport === code,
  );

  const facilityMatch =
    sportMatches.find(
      (f) =>
        f.properties.field_number &&
        fieldId &&
        normalizeFieldId(f.properties.field_number) ===
          normalizeFieldId(fieldId),
    ) || (sportMatches.length === 1 ? sportMatches[0] : null);

  if (facilityMatch) {
    const fieldNum = facilityMatch.properties.field_number;
    const sub = fieldNum ? `Field ${fieldNum}` : eventFacility;
    facilityMatch.properties.display_name = `${eventProperty}: ${sub}`;
    return facilityMatch;
  }
  return null;
}

async function getFeatureByName(
  event,
  parksPermitAreasData,
  athleticFacilitiesData,
  parksPropertiesData,
) {
  const location = event.event_location;
  if (!location) return null;

  const borough = event.event_borough;

  if (location.includes(":")) {
    const [property, facility] = location.split(":").map((s) => s.trim());
    // A street written after the colon is more precise than the park:
    const segment = parseStreetSegment(facility);
    if (segment) {
      const street = await getSegmentFeature(segment, borough, event);
      if (street) return street;
    }
    // Look for facility match:
    const feature =
      getFacilityByName(
        property,
        facility,
        athleticFacilitiesData,
        parksPropertiesData,
      ) ||
      // If facility match not found, look for park match:
      getParkByName(
        property,
        borough,
        parksPermitAreasData,
        parksPropertiesData,
      );
    // if (!feature) console.warn('Could not match to facility', location)
    return feature;
  }

  const segment = parseStreetSegment(location);
  if (segment) return getSegmentFeature(segment, borough, event);

  // If no ':' and not street segment, try park by name:
  return getParkByName(
    location,
    borough,
    parksPermitAreasData,
    parksPropertiesData,
  );
}

function getFeatureByCemsid(cemsid, parksPermitAreasData) {
  const cemsMatch = parksPermitAreasData.find((permitArea) => {
    return parseInt(permitArea.properties.cemsid) === parseInt(cemsid);
  });
  if (cemsMatch) {
    const park = cemsMatch.properties.propertyname;
    const sub = cemsMatch.properties.name;
    cemsMatch.properties.display_name =
      !sub || sub === park ? park : park ? `${park}: ${sub}` : sub;
  }
  return cemsMatch;
}

function getFeaturesByDistrict(event, fallbackDistricts) {
  const area = fallbackDistrictTypes[FALLBACK_DISTRICT];
  return area.getIds(event).flatMap((id) => {
    const polygon = fallbackDistricts.find(
      (f) => Number(f.properties[area.idField]) === id,
    );
    if (!polygon) return [];
    return [
      {
        type: "Feature",
        geometry: polygon.geometry,
        properties: {
          system: `${FALLBACK_DISTRICT}:${id}`,
          display_name: `${area.label} ${id}`,
          approximate: true,
        },
      },
    ];
  });
}

async function getFeaturesFromEvent(
  event,
  parksPermitAreasData,
  athleticFacilitiesData,
  parksPropertiesData,
) {
  // Get all cemsids and location names:
  const cemsids = String(event.cemsid || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const locations = (event.event_location || "")
    .split(",")
    .map((s) => s.replace(/\s+/g, " ").trim())
    .filter(Boolean);

  const features = [];

  // Match by cemsid:
  for (const cemsid of cemsids) {
    if (cemsid === "0") continue; // ignore placeholder 0
    const feature = getFeatureByCemsid(cemsid, parksPermitAreasData);
    if (feature) features.push(feature);
  }

  // Match by name:
  for (const location of locations) {
    const feature = await getFeatureByName(
      { ...event, event_location: location, cemsid: null },
      parksPermitAreasData,
      athleticFacilitiesData,
      parksPropertiesData,
    );
    if (feature) features.push(feature);
  }

  // Dedupe by feature id or coordinates:
  const byKey = new Map();
  for (const f of features) {
    const key = f.properties.system || JSON.stringify(f.geometry.coordinates);
    if (!byKey.has(key)) byKey.set(key, f);
  }
  const deduped = [...byKey.values()];

  // Prioritize more precise match:
  const uniqueMatch = deduped.filter((f, i) => {
    const parkId = f.properties.gispropnum;
    if (!f.properties.approximate || !parkId) return true;
    return !deduped.some(
      (o, j) =>
        o.properties.gispropnum === parkId &&
        (!o.properties.approximate || j < i),
    );
  });

  return uniqueMatch;
}

function writeGeoJSON(featureCollection) {
  const tempPath = `${OUTPUT_FILENAME}.tmp`;
  fs.writeFileSync(tempPath, JSON.stringify(featureCollection));
  fs.renameSync(tempPath, OUTPUT_FILENAME);
}

async function processEvents() {
  const featureMap = new Map();
  const start = new Date();
  const end = new Date();
  end.setDate(start.getDate() + 7);

  const currentEvents = await fetchAll(
    EVENTS_API,
    WEEK_FILTER
      ? {
          extraParams: {
            // https://dev.socrata.com/docs/queries/where.html
            $where: `start_date_time >= '${start.toISOString().replace("Z", "")}' AND 
        start_date_time <= '${end.toISOString().replace("Z", "")}'`,
          },
        }
      : undefined,
  );
  const {
    parksPermitAreasData,
    athleticFacilitiesData,
    parksPropertiesData,
    fallbackDistricts,
  } = await loadReferenceData();

  const events = currentEvents.map((e) => ({
    key: `${e.event_id}_${e.start_date_time}`,
    ...e,
  }));

  let matchedCount = 0;
  let approximateParkCount = 0;
  let approximateDistrictCount = 0;
  let unmatchedCount = 0;

  for (const event of events) {
    let matches = await getFeaturesFromEvent(
      event,
      parksPermitAreasData,
      athleticFacilitiesData,
      parksPropertiesData,
    );

    if (matches.length > 0) {
      if (matches.every((f) => f.properties.approximate)) {
        approximateParkCount++;
      } else {
        matchedCount++;
      }
    } else {
      // Fallback to district if no match found:
      matches = getFeaturesByDistrict(event, fallbackDistricts);
      if (matches.length > 0) {
        approximateDistrictCount++;
      } else {
        unmatchedCount++;
      }
    }

    // If approximate match used, save name to a separate field:
    if (matches.length > 0 && matches.every((f) => f.properties.approximate)) {
      event.approximate_name = matches
        .map((f) => f.properties.display_name)
        .join(", ");
    }

    if (matches.length === 1) {
      // one location for this event:
      const feature = matches[0];
      const key =
        feature.properties.system ||
        JSON.stringify(feature.geometry.coordinates);

      if (!featureMap.has(key)) {
        featureMap.set(key, {
          ...feature,
          properties: {
            ...feature.properties,
            events: [event],
          },
        });
      } else {
        featureMap.get(key).properties.events.push(event);
      }
    } else if (matches.length > 1) {
      // multiple locations for this event:
      featureMap.set(`event:${event.key}`, {
        type: "Feature",
        geometry: {
          type: "GeometryCollection",
          geometries: matches.map((f) => f.geometry),
        },
        properties: {
          display_name: event.event_name,
          part_names: matches.map((f) => f.properties.display_name),
          events: [event],
        },
      });
    }
  }

  const featureCollection = {
    type: "FeatureCollection",
    features: Array.from(featureMap.values()).map((f) => ({
      ...f,
      properties: { ...f.properties, area: geometryArea(f.geometry) },
    })),
  };

  console.log(
    `${events.length} events: ${matchedCount} matched, ${approximateParkCount} park fallback, ${approximateDistrictCount} district fallback, ${unmatchedCount} not included; ${featureMap.size} unique map features`,
  );

  writeGeoJSON(featureCollection);
}

processEvents().catch((err) => {
  console.error("processEvents failed:", err);
  process.exit(1);
});
