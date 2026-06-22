#!/usr/bin/env node

const { program } = require('commander');
const TicketChecker = require('./ticketChecker');
const { CITIES, CITY_NAMES } = require('./constants');

// Suppress the punycode deprecation warning
process.noDeprecation = true;

program
  .version('1.0.0')
  .description('Check Vanilla Sky ticket availability')
  .option('-d, --departure <city>', 'Departure city name or ID')
  .option('-a, --arrival <city>', 'Arrival city name or ID')
  .option('-s, --start-date <date>', 'Start date (YYYY-MM-DD)')
  .option('-e, --end-date <date>', 'End date (YYYY-MM-DD)')
  .option('-r, --check-return', 'Check return flights too')
  .option('-q, --check-quantity', 'Check maximum quantity of available tickets')
  .option('-l, --list-cities', 'List available cities')
  .option('-cd, --check-destinations <city>', 'Check available destinations from a city (name or ID)')
  .option('-cf, --check-flights <cities>', 'Check flight schedule (format: departure,arrival — names or IDs)');

program.parse(process.argv);

const options = program.opts();

/**
 * Resolve a user-supplied city (name or ID) to its numeric city ID.
 * Names are matched case-insensitively and trimmed. Numeric IDs that are
 * already valid are returned as-is for backwards compatibility.
 * Throws a friendly error for unknown cities.
 */
function resolveCity(input) {
  const value = String(input).trim();
  if (CITY_NAMES[value]) {
    return value;
  }
  const match = Object.keys(CITIES).find(
    name => name.toLowerCase() === value.toLowerCase()
  );
  if (match) {
    return CITIES[match];
  }
  throw new Error(`Unknown city: "${input}". Run with -l to see available cities.`);
}

async function main() {
  if (options.listCities) {
    const cities = TicketChecker.getCities();
    console.log('\nAvailable cities:');
    for (const name of Object.keys(cities)) {
      console.log(`  ${name}`);
    }
    return;
  }

  if (options.checkDestinations) {
    let departureId;
    try {
      departureId = resolveCity(options.checkDestinations);
    } catch (error) {
      console.error(`\nError: ${error.message}`);
      return;
    }
    const checker = new TicketChecker();
    try {
      const destinations = await checker.checkDestinations(departureId);
      console.log('\nAvailable destinations:');
      console.log(JSON.stringify(destinations, null, 2));
    } catch (error) {
      console.error('Error checking destinations:', error);
    }
    return;
  }

  if (options.checkFlights) {
    const [departureInput, arrivalInput] = options.checkFlights.split(',');
    if (!departureInput || !arrivalInput) {
      console.error('Error: Please provide both departure and arrival cities separated by a comma');
      return;
    }
    let departureId, arrivalId;
    try {
      departureId = resolveCity(departureInput);
      arrivalId = resolveCity(arrivalInput);
    } catch (error) {
      console.error(`\nError: ${error.message}`);
      return;
    }
    const checker = new TicketChecker();
    try {
      const schedule = await checker.checkFlightSchedule(departureId, arrivalId);
      console.log('\nFlight schedule:');
      console.log(JSON.stringify(schedule, null, 2));
    } catch (error) {
      console.error('Error checking flight schedule:', error);
    }
    return;
  }

  if (!options.departure || !options.arrival || !options.startDate) {
    console.error('\nError: Please provide departure (-d), arrival (-a) and start date (-s)');
    program.help();
    return;
  }

  const startDate = new Date(options.startDate);
  const endDate = options.endDate ? new Date(options.endDate) : startDate;

  if (isNaN(startDate.getTime()) || isNaN(endDate.getTime())) {
    console.error('\nError: Invalid date format. Please use YYYY-MM-DD');
    return;
  }

  let departure, arrival;
  try {
    departure = resolveCity(options.departure);
    arrival = resolveCity(options.arrival);
  } catch (error) {
    console.error(`\nError: ${error.message}`);
    return;
  }

  const checker = new TicketChecker({
    departure,
    arrival,
    startDate,
    endDate,
    checkReturn: options.checkReturn,
    checkQuantity: options.checkQuantity,
    onResult: (results) => {
      console.log('\nAvailable flights:');
      if (results.length === 0) {
        console.log('No flights available for the selected dates');
      } else {
        results.forEach(result => {
          console.log(`\n${result.date}: ${result.departureName} -> ${result.arrivalName}`);
          console.log(`  Direction: ${result.direction}`);
          if (options.checkQuantity) {
            console.log(`  Maximum tickets available: ${result.count || 0}`);
          }
        });
      }
    }
  });

  await checker.check();
}

main().catch(err => {
  console.error('Error:', err);
  process.exit(1);
}); 