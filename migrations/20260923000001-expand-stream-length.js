'use strict';

module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.changeColumn('classes', 'stream', {
      type: Sequelize.STRING(50),
      allowNull: true,
      defaultValue: 'regular',
    });
    await queryInterface.changeColumn('enrollments', 'stream', {
      type: Sequelize.STRING(50),
      allowNull: true,
      defaultValue: 'regular',
    });
  },

  async down(queryInterface, Sequelize) {
    await queryInterface.changeColumn('classes', 'stream', {
      type: Sequelize.STRING(20),
      allowNull: true,
      defaultValue: 'regular',
    });
    await queryInterface.changeColumn('enrollments', 'stream', {
      type: Sequelize.STRING(20),
      allowNull: true,
      defaultValue: 'regular',
    });
  },
};
