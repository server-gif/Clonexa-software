# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.53.0] - 2026-12-18

### Added
- Python crawl engines with full-site cloaking, bundled in installers
- Website URL validation: only real website links are accepted, with a clear error message

### Fixed
- run Build workflow on branch pushes
- Cloaking mode cloned only the first page when Google Chrome was not available
- Clear "Google Chrome is required" message instead of a misleading Playwright hint
- Proxy check reported "wrong username or password" for a refused connection when the port contained 407

## [0.52.1] - 2026-12-04

### Added
- Initial release

## [0.52.0] - 2026-12-04

### Added
- initial commit of Clonexa

### Changed
- set release repo and remove license file

## [0.51.0] - 2026-11-10

### Added
- initial public version of Clonexa

### Added

### Changed
- v0.51.0 [skip ci]

### Added

## [Unreleased]

### Changed

- Add conventional commit hooks and automated changelog generation.
