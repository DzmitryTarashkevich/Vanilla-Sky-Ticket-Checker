#!/usr/bin/env node

const { program } = require('commander');
const TicketChecker = require('./ticketChecker');

// Suppress the punycode deprecation warning
process.noDeprecation = true;

program
  .version('1.0.0')
  .description('Check Vanilla Sky ticket availability')
  .option('-d, --departure <id>', 'Departure city ID')
  .option('-a, --arrival <id>', 'Arrival city ID')
  .option('-s, --start-date <date>', 'Start date (YYYY-MM-DD)')
  .option('-e, --end-date <date>', 'End date (YYYY-MM-DD)')
  .option('-r, --check-return', 'Check return flights too')
  .option('-q, --check-quantity', 'Check maximum quantity of available tickets')
  .option('-l, --list-cities', 'List available cities')
  .option('-cd, --check-destinations <id>', 'Check available destinations from a city')
  .option('-cf, --check-flights <ids>', 'Check flight schedule (format: departureId,arrivalId)');

program.parse(process.argv);

const options = program.opts();

async function main() {
  if (options.listCities) {
    const cities = TicketChecker.getCities();
    console.log('\nAvailable cities:');
    for (const [name, id] of Object.entries(cities)) {
      console.log(`  ${name}: ${id}`);
    }
    return;
  }

  if (options.checkDestinations) {
    const departureId = options.checkDestinations;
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
    const [departureId, arrivalId] = options.checkFlights.split(',');
    if (!departureId || !arrivalId) {
      console.error('Error: Please provide both departure and arrival IDs separated by a comma');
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
  
  const checker = new TicketChecker({
    departure: options.departure,
    arrival: options.arrival,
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